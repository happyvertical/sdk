# Sandbox contract test matrix

New package implementation. Node SDK runtime, no database/dialect dependency. `pnpm --filter @happyvertical/sandbox test` executes the test file `src/nomad.test.ts`. Fake Nomad transport is the external-contract executor and a shared serialized journal fixture represents durable host custody. One child-process fixture exercises real, incremental stdin/stdout/stderr. Live deployment is intentionally outside this test matrix.

| Invariant | Trigger / actor | Allow | Deny/failure | Executor / contract edge | Test level |
| --- | --- | --- | --- | --- | --- |
| Host-granted scoped ownership | Start, reads, exec, stop by host | Matching live grant and allocation; scoped stop after revoke | Unknown profile, malformed selector, foreign handle, wrong allocation group, revoked exec | Journal lock, Nomad HTTP scope, task verification | Adapter integration |
| Dispatch idempotency | Concurrent start and restart | One POST, same handle across adapters after journal key reordering | Unknown outcome does not redispatch, mismatched refs or profile fields, stopped-handle reuse | Shared journal, Nomad job POST and GET metadata | Adapter integration |
| Sensitive bytes stay host-side | Dispatch | Scope/idempotency/fingerprint only | Malformed selector | Exact recorded POST, no payload | Adapter integration |
| Process and file request | Host exec/read/write | Literal executable/argv, binary stdin, cwd helper, bounded raw read/write | Traversal/outside path | Real command payload, helper argv contract; image-side fd confinement deployment test pending | Integration |
| Foreground custody | Open exec across adapters | New exec permitted only after durable valid exit | Parallel/restarted adapter blocked while previous process pending | Shared journal, persisted exec intent | Integration |
| Duplex lifecycle | Multiple input turns in one process | Incremental stdout/stderr, omitted zero exit code in the result object, EOF separately | Abrupt close, malformed terminal result | Real child + fake WebSocket frames, non-TTY exec API | Integration |
| Deadline isolation | Socket handshake, process I/O and HTTP status | Healthy stream remains connected through handshake deadline and sends heartbeat | Handshake and process share the host cap, never/late handshake stops allocation, late socket closes, stalled status times out | Host transport deadlines and readback | Integration |
| Limits/backpressure | Output/input while active | Chunked writes await socket buffer availability and release terminal subscriptions after sending | Concurrent write, slow consumer cap, cumulative output cap, cancellation during a blocked send | Bounded queues, fake WebSocket | Integration |
| Cancellation and stop | Deadline, caller cancel, disconnect | Verified job is deregistered even with anomalous allocation evidence, stopped only with terminal readback for recorded allocation | Denied cleanup, malformed or missing readback, replacement without original, and lost or unknown allocation status keep custody unresolved | Deregister job and poll allocation state until terminal | Integration |
| Startup reconciliation | Allocation fails to become runnable | Durable record and cleanup | Startup timeout and cleanup confirmation | Nomad list/status | Integration |

Architecture authority: SDK owns typed adapter interfaces and protocol; trusted host owns opaque grant and durable custody store plus deployment configuration; Nomad owns dispatch and allocation mutations; image helper owns secure confined filesystem operations. No existing writer replaced. Installed export is checked by package build/pack smoke; production host registration and actual Nomad image/network/ACL verification remain activation prerequisites. A host-supplied journal is required for restart safety; fixture serializes saves across independently created adapters.

## Concrete transport coverage

`pnpm --filter @happyvertical/sandbox test` also runs `src/nomad-transport.test.ts`. Actual isolated loopback HTTP/WebSocket servers model the Nomad protocol and use a synthetic ACL token. The TLS fixture requires a local OpenSSL CLI to generate an ephemeral self-signed loopback CA and key, then removes the temporary directory before exercising the sockets. Node runtime with real HTTP/WS sockets; no SQL executor or persistent mutation in this transport. Host owns token custody and endpoint configuration; SDK owns origin, framing and limits; the allocation backend retains durable operation authority.

| Invariant | Trigger / actor | Allow | Deny/failure | Executor / contract edge | Test level |
| --- | --- | --- | --- | --- | --- |
| ACL custody | Authenticated host transport request/upgrade | Current token in HTTP and WS header, rotating host callback | Invalid/throwing credential, no token in path/body/errors | Actual loopback HTTP/WS; host resolver | Integration |
| Origin and routing | Relative backend paths | Approved dispatch/read/stop and exec path/query | Raw URL, traversal, unknown API, duplicate/wildcard namespace, token query, unsafe body, untrusted TLS and HTTP/upgrade redirects | Actual origin, synthetic loopback TLS CA, second loopback destination and strict canonical allowlist | Integration |
| Response bounds | HTTP read | JSON within limit, bounded status-only errors | Oversize, malformed body, deadline and caller abort | Actual chunked HTTP response | Integration |
| Duplex protocol | Backend alloc-exec | Multiple input/output turns, independent stderr/EOF/exit, HTTP stop/readback | Abrupt disconnect, binary frame, malformed/overflow fragments | Actual socket connected to backend, Nomad frame protocol | Integration |
| Buffer/lifecycle | Transport send/receive and handshake | Ordered sequential sends, bounded callback, explicit close | Concurrent sends, backed-up outbound socket timeout, queue overflow, stalled token/handshake, caller abort | Actual WS upgrade, receiver and queue | Integration |

Public types/exports and external pinned dependency are verified via pack and consumer import. Actual Nomad deployment and its private CA are activation prerequisites.

## Filesystem journal coverage

The SDK extends its journal contract with the existing Work filesystem layout. The host still owns directory, record, lock, and reconciliation custody. The Work fixture's journal writer is replaced at host composition by the SDK factory while retaining the same hashed record and lock names. Existing records remain readable without migration. Until cutover, the old and new writers use the same exclusive lock protocol. Package tests require Node on a POSIX host with a local filesystem. No SQL, remote services, or deployment are involved.

| Invariant | Trigger / actor | Allow | Deny/failure | Executor / contract edge | Test level |
| --- | --- | --- | --- | --- | --- |
| Durable intent | Host save followed by callback failure | Later instance reads the saved intent and updates it | Invalid or oversized records never become custody state | File and directory sync, atomic rename, legacy JSON layout | Filesystem integration |
| Exclusive ownership | Concurrent same-ID actions | Same instance queues; different IDs can proceed | A second instance or retained lock refuses entry; an escaped save cannot write after callback | Independent instances sharing an atomic directory lock | Filesystem integration |
| Release failure | Filesystem error after a host action saved a record | Successful release permits the next action to read the committed record | Failed directory removal returns sanitized `uncertain` and preserves both the committed record and the lock | Real POSIX directory made nonempty during the callback | Filesystem regression |
| Private custody | Host opens pre-provisioned directory and records | Canonical private directory and owner-only files | Relative or symlinked paths, public/nonregular/linked files, corrupt records fail closed | POSIX ownership, no-follow file open, bounded decoding | Filesystem integration |

Validation: `pnpm --filter @happyvertical/sandbox test src/nomad-journal.test.ts`; package typecheck covers the public export. The archived SDK has no factory, so the compatibility test uses the Work writer’s original filename and JSON layout.

## Local Docker, Kubernetes & Shared Contract coverage

`pnpm --filter @happyvertical/sandbox test` also executes:
- `src/docker.test.ts` (hardened Docker CLI flags, operator egress opt-in, non-root & mount confinement, foreground-only exec timeout preserving background processes, symlink-safe `readFile`/`writeFile`, start-failure/label-tamper cleanup, plus optional live-daemon verification when `SANDBOX_DOCKER_TEST_IMAGE` is set).
- `src/kubernetes.test.ts` and `src/kubernetes-transport.test.ts` (hardened Pod securityContext, bounded diagnostic `/log` + Pod deletion on failure, foreground-only exec timeout preserving background servers, symlink-safe `readFile`/`writeFile`, TLS + Bearer auth + binary `v5.channel.k8s.io` loopback HTTP/WS transport).
- `src/contract.test.ts` (shared executable `SandboxBackend` contract suite running identically across Nomad, Docker, and Kubernetes: scoped idempotent lifecycle, authorization/ownership, direct argv & nonzero exit, interactive non-TTY `openProcess`, output limits, workspace confinement, and backend timeout isolation semantics).
