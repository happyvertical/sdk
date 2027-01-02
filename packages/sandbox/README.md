# @happyvertical/sandbox

Job-long sandbox operations with Nomad Docker allocation, local Docker, and Kubernetes Pod backends. The host owns the active job scope, deployment profile, workspace materialization, authentication, and durable custody. The SDK has no orchestrator or provider dependency.

## Usage

```ts
import { createNomadSandboxBackend } from '@happyvertical/sandbox';
import type { NomadSandboxOptions } from '@happyvertical/sandbox';

// Supplied by the authenticated host when composing its worker runtime.
declare const options: NomadSandboxOptions;
const backend = createNomadSandboxBackend(options);
const handle = await backend.start({
  scopeId: 'job-attempt-ref',
  idempotencyKey: 'attempt-start-ref',
  imageRef: 'approved-worker-profile',
  workspaceRef: 'workspace-ref',
});
try {
  const result = await backend.exec(handle, {
    executable: 'git',
    argv: ['status', '--short'],
    cwd: '.',
    timeoutMs: 10_000,
    maxOutputBytes: 128_000,
  });
  console.log(result.exitCode, new TextDecoder().decode(result.stdout));
} finally {
  await backend.stop(handle);
}
```

`SandboxBackend` exposes `start`, `exec`, `openProcess`, `readFile`, `writeFile`, `status`, and `stop`. Every operation requires the host-issued handle and scope. `exec` receives executable and argv directly with optional string or byte stdin. It returns separate byte stdout/stderr, exit code and integer duration; a nonzero exit is a normal process result. `openProcess` is a long-lived non-TTY process with separate single-consumer async stdout/stderr iterables, `writeInput(Uint8Array)`, `closeInput()`, `wait()`, and `cancel()`. Consume output concurrently with input, await each write or close before initiating the next, and keep stdin open across interactive turns. EOF on either output stream does not complete the process. Only a valid terminal exit frame does. An abrupt WebSocket close fails with a bounded `SandboxError` and triggers confirmed allocation shutdown.

## Nomad host contract

- `profiles` maps approved opaque `imageRef` selectors to fixed namespace, parameterized parent job, task group, Docker task, workspace root and image helper executable. Register the template separately using administrative authority, with `scope_id`, `idempotency_key`, and `request_fingerprint` declared in `meta_required` so the parent accepts the SDK dispatch metadata. Deploy a single non-rescheduled allocation with an immutable approved image, deadline, restricted network and no host mounts or ambient control-plane token. Nomad deployment/operator policy owns isolation.
- `authorize` validates live scope, current grant and all reference selectors before each operation. Ordinary calls require an active scope. The `stop` operation needs a narrowly scoped host cleanup grant that remains valid when a worker claim is revoked, so cleanup can still remove its allocation. The host should stop the sandbox when an attempt or claim is revoked, including during a long-lived process.
- `journal` is durable, shared across adapter instances, and serializes all operations for each deterministic handle ID. `withLock` must hold an exclusive lock for the entire operation, each `save` must persist immediately and survive failure or restart, and the stored record remains host private. Keep stopped records as idempotency tombstones for the lifetime of the attempt. Provision the journal outside the worker; a process-local store is only suitable for tests. The journal owns custody and intents. Nomad owns actual job/allocation lifecycle, and the SDK reads it back before running operations or confirming stop.
- `transport` is an authenticated host HTTP/WebSocket client. It receives relative Nomad API paths, including namespace and JSON-encoded argv. Configure the Nomad endpoint and ACL credential outside this library, authenticate HTTP and WebSocket upgrades, enforce TLS as appropriate, honor the abort signal, disable unsafe redirect/cross-origin behavior, avoid logging sensitive command URLs/frames, and enforce response/frame/in-flight buffering limits. `openExec` returns a text-frame duplex socket. Each `send` awaits acceptance by a bounded outgoing queue; `messages` yields received frames in order with bounded buffering; both must stop on socket close.
- Startup dispatch sends only `scope_id`, `idempotency_key`, and `request_fingerprint` via job metadata, plus a deterministic Nomad idempotency token. No payload, workspace or credential bytes, refs to credentials/workspaces, or command content are dispatched. The host resolves and provisions workspace/authentication separately using its private custody and approved provisioning path. The fingerprint binds all opaque refs. On uncertainty the SDK reads jobs by parent prefix and checks the exact metadata, using the persisted dispatch intent to prevent a second POST even after restart. If readback finds zero or multiple matches, the host must reconcile custody with Nomad before using a new attempt key. An already-dispatched job never silently changes allocation, and a stopped handle is never reused.
- Normal exit preserves the allocation for further commands. Cancellation, process deadline, output overflow, malformed stream or ambiguous exec connection invalidates the entire sandbox, deregisters the verified dispatched job without purge and polls until Nomad reports the job stopped and all listed allocations terminal, including any previously recorded allocation. Job deregistration uses the verified job identity even when allocation evidence is anomalous. Missing, lost, or unverified allocation evidence keeps custody unresolved. Status reports `stopped` only after confirmed cleanup. An exec intent is persisted before the handshake and cleared after a valid terminal exit, so a second foreground process (including after host restart) is refused while the earlier process could still exist. If a host restart loses the active WebSocket, stop and reconcile the allocation. Nomad API/ACL decisions and host journal authorization are authoritative. The SDK doesn't authenticate workers, install an image or supply a job template.

The implementation uses the documented [Nomad job dispatch/allocations/stop endpoints](https://developer.hashicorp.com/nomad/api-docs/jobs) and [allocation exec WebSocket](https://developer.hashicorp.com/nomad/api-docs/allocations#exec-allocation) with `tty=false`, direct JSON argv, base64 stdin/out/err frames, close-input and output EOF frames, terminal exit and application-level heartbeat. The default host caps are 60 seconds lifecycle, five minutes per process, 16 MiB total output, 1 MiB backlog per output stream (also at most 1024 queued chunks), and a ten-second heartbeat. The requested start deadline is bounded by the host lifecycle deadline. The host process cap covers both the exec handshake and the running process. `exec` and `openProcess` can request a shorter timeout, and file helpers use the host cap. Requested output limits are bounded by the host output cap. A long-lived process has a fixed overall deadline and cumulative output byte cap. Slow readers trigger bounded failure and allocation teardown. Concurrent caller writes are rejected; each sequential write is chunked into 16 KiB frames and awaits transport backpressure. Max input per write or one-shot command is 16 MiB, each direct argument up to 32 KiB and total argv JSON up to 128 KiB. Host HTTP and WebSocket implementations may impose tighter URL limits.

## Approved image helper contract

Nomad allocation exec exposes neither a working-directory parameter nor a secure workspace file endpoint. Images implementing cwd/file operations must provide a trusted executable configured as `helperExecutable` in the profile. Its immutable workspace root must match `workspaceRoot`. These direct argv forms are required:

- `helper exec RELATIVE_DIRECTORY EXECUTABLE ...ARGV` changes cwd beneath the workspace and directly executes the executable with argv. A command without cwd uses the Nomad task's default working directory directly.
- `helper read RELATIVE_PATH` streams the regular file's raw bytes on stdout, returning nonzero when denied or unavailable.
- `helper write RELATIVE_PATH` reads raw stdin to EOF and atomically replaces a regular file at the permitted location, returning nonzero on failure.

The SDK rejects absolute paths outside the workspace, traversal components, NUL, control characters and backslashes, and sends normalized relative paths. The image helper must implement race-safe, descriptor-based confinement beneath the fixed root (including symlinks, mount/magic links, and rename races), perform cwd changes and regular file opens using the verified descriptors, reject special files, stream input safely and apply bounded atomic writes. A command's filesystem access is subject to the actual isolated image/container policy. This helper is an explicit trusted host deployment prerequisite, independent of Nomad's HTTP API. No helper is provisioned by the SDK.

## Validation

`pnpm --filter @happyvertical/sandbox test` runs the offline lifecycle and protocol fixtures, including a real child process behind the injected Nomad transport. OpenSSL CLI is required only for the concrete transport’s ephemeral loopback TLS fixture. See [test matrix](./TEST-MATRIX.md). Package build and public types use the normal SDK workspace commands. Live Nomad scheduling, real ACL/network policy, credential provisioning and an approved image helper are deployment-dependent and need integration validation before activation.

## Concrete authenticated host transport

For Node hosts, `createNomadTransport` implements the trusted HTTP and WebSocket client using Node HTTP/TLS and the pinned `ws` client. Hosts can continue injecting their own `NomadTransport` when deployment-specific routing requires one.

```ts
import { createNomadSandboxBackend, createNomadTransport } from '@happyvertical/sandbox';
import type { NomadSandboxOptions } from '@happyvertical/sandbox';

declare const hostOptions: Omit<NomadSandboxOptions, 'transport'>;
declare const nomadOrigin: string; // operator configuration, e.g. https origin
declare function readHostNomadToken(signal: AbortSignal): Promise<string>;

const backend = createNomadSandboxBackend({
  ...hostOptions,
  transport: createNomadTransport({
    baseUrl: nomadOrigin,
    resolveToken: readHostNomadToken,
  }),
});
```

`resolveToken` is a host-owned callback to existing credential custody. It receives the operation's abort signal and resolves the current token for each request/upgrade; the SDK only sends it in `X-Nomad-Token`. The origin must be the exact HTTPS Nomad origin with no path/query/userinfo/fragment, and TLS verifies the server certificate and hostname. A host-private CA can be supplied as `ca`. `allowInsecureLoopback: true` permits a literal `http://127.0.0.1` or `http://[::1]` origin for offline local fixtures only. HTTP and WebSocket redirects are refused, including same-origin redirects. The transport does not forward credentials to other origins, use proxy configuration, enable WebSocket compression, or return raw upstream HTTP error bodies, close reasons, or transport error causes. The API path and query allowlist covers the existing sandbox backend's list, dispatch, allocation read, deregistration and non-TTY exec calls. Scope authorization and durable custody stay with the sandbox backend and host.

The transport has independent whole-operation deadlines (HTTP 30 seconds, upgrade 15 seconds, WebSocket send 15 seconds), including credential lookup. A successful upgrade detaches the handshake deadline, permitting job-long streaming under the sandbox process's own deadline. Configurable options cap HTTP request body (64 KiB), response (4 MiB), WebSocket message including fragments (1 MiB), queued bytes (2 MiB), and queued messages (1024). HTTP responses also cap chunk count (4096); WebSocket receiver caps fragments and buffered chunks (1024 each). Each outgoing text send resolves after the WebSocket write callback; concurrent caller sends fail. Ping replies share bounded outgoing capacity and failures terminate the socket. Slow readers, fragmented message overflow, malformed/binary messages and abrupt close propagate bounded errors or connection EOF. Explicit close terminates the socket immediately; the backend performs allocation cleanup after disconnect, cancel or timeout. All limits can be tightened to fit the host deployment.

Protocol references: [Nomad ACL authentication](https://developer.hashicorp.com/nomad/api-docs#authentication), [Nomad allocation exec](https://developer.hashicorp.com/nomad/api-docs/allocations#exec-allocation), and [`ws` 8.21.0 supported client options](https://github.com/websockets/ws/blob/8.21.0/doc/ws.md).

## Local filesystem custody

Use `createFileNomadSandboxJournal(directory)` as the backend's `journal` for a single POSIX host with a local filesystem that supports atomic rename and directory fsync.

```ts
import { createFileNomadSandboxJournal } from '@happyvertical/sandbox';

const journal = createFileNomadSandboxJournal('/srv/nomad/custody');
```

Provision the existing directory as an absolute, canonical path owned by the host account with owner-only permissions, under trusted parents. Keep the path stable while the journal runs and outside worker access. Each save atomically replaces an owner-only JSON record of at most 64 KiB and syncs it before returning. Committed saves survive rejected callbacks. The layout matches the Work host journal's SHA-256-derived `.json` records and `.lock` directories.

One journal instance queues actions for each ID. A concurrent holder in another instance or process, or a lock left after a crash or uncertain write, causes an `uncertain` error. An I/O failure during release also returns `uncertain` without exposing the custody path. Saved records remain committed. If the lock remains, keep it until an operator verifies no writer is active and reconciles the journal with Nomad. For hosts on multiple machines, supply a durable journal with shared locking.

## Local Docker backend

`createDockerSandboxBackend(options)` provides a hardened local Docker job-long `SandboxBackend` using `createDockerCliRunner()` by default (or an injectable `DockerRunner` for tests and custom runners).

- **Hardened defaults:** `--network none` (non-`'none'` networks require `allowEgress: true`; `host` and `container:*` are always denied), `--cap-drop ALL`, `--security-opt no-new-privileges`, non-root numeric `--user` (e.g., `65532:65532`; required when tmpfs mounts are enabled), `--memory`, `--cpus`, `--pids-limit`, `--init`, opaque authorization-bound container names (`hv-sbx-<hash24>`) and labels (including profile digest), and zero host secrets in container env/spec.
- **Foreground-only exec timeouts:** Each `exec` or `openProcess` runs a startup readiness handshake and tracks the foreground wrapper via kernel process state (without workload-writable PID files); timing out or cancelling kills only that foreground process tree while keeping the container and any background servers alive across subsequent `exec` calls.
- **Workspace confinement:** `readFile` and `writeFile` delegate to `helperExecutable` when configured, or use a descriptor-pinned `python3` (`openat` + `O_NOFOLLOW` + `fstat`) implementation (failing closed when neither is available), rejecting traversal, backslashes, control characters, and symlink swaps while enforcing `maxBytes` / `maxOutputBytes`.
- **Cleanup & reconciliation:** `stop`, start failures, and start timeouts run `docker rm -f` and verify container removal; repeated `start` calls with the same `(scopeId, idempotencyKey)` reconcile matching live containers idempotently.

## Kubernetes Pod backend

`createKubernetesSandboxBackend(options)` and `createKubernetesTransport(options)` provide a hardened Kubernetes Pod job-long `SandboxBackend` over an authenticated HTTP + binary WebSocket (`v5.channel.k8s.io` / `v4.channel.k8s.io`) transport.

- **Hardened Pod spec:** `restartPolicy: 'Never'`, `automountServiceAccountToken: false`, `enableServiceLinks: false`, `hostNetwork: false`, `hostPID: false`, `hostIPC: false`, `runAsNonRoot: true`, non-zero UID/GID/fsGroup, `allowPrivilegeEscalation: false`, `capabilities: { drop: ['ALL'] }`, `seccompProfile: { type: 'RuntimeDefault' }`, resource requests/limits, and authorization-bound pod names (`hv-sbx-<hash24>`) and annotations.
- **Foreground-only exec timeouts & streaming:** Non-TTY `openProcess` requires `v5.channel.k8s.io` and streams binary channel frames (`0` stdin, `1` stdout, `2` stderr, `3` status, `255` close stdin); foreground timeouts/cancellations terminate only the foreground exec tree via kernel process state while preserving running background servers.
- **Bounded logs, file I/O & cleanup:** Diagnostic log fetches on failed Pod startup cap `tailLines` and `limitBytes`; `readFile` and `writeFile` enforce workspace confinement and `maxBytes`; `stop` and startup failures delete the Pod (`DELETE ?gracePeriodSeconds=0`) and confirm removal via `404` readback.
