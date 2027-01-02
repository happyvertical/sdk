import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createKubernetesSandboxBackend,
  type KubernetesExecSocket,
  type KubernetesSandboxOptions,
  type KubernetesTransport,
} from './kubernetes.js';
import type { SandboxStartRequest } from './types.js';

const baseRequest: SandboxStartRequest = {
  scopeId: 'scope-k8s-1',
  idempotencyKey: 'attempt-k8s-1',
  imageRef: 'node-pod',
  workspaceRef: 'ws-k8s',
  credentialRef: 'cred-k8s',
};

function createFakeKubernetesHost(workspaceDir: string, stateDir: string) {
  const pods = new Map<string, Record<string, unknown>>();
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const execCommands: string[][] = [];
  let failCreate = false;
  let podPhaseOverride: string | undefined;
  let tamperAnnotation = false;
  let denyDelete = false;
  let stallHandshake: boolean | 'once' = false;
  let failOpenExec = false;
  let lastLogQuery: string | undefined;
  let uidSeq = 0;

  const translateArg = (arg: string) => {
    if (arg === workspaceDir || arg.startsWith(`${workspaceDir}/`)) return arg;
    if (arg === '/workspace') return workspaceDir;
    if (arg.startsWith('/workspace/')) {
      return `${workspaceDir}${arg.slice('/workspace'.length)}`;
    }
    return arg;
  };

  const transport: KubernetesTransport = {
    async request(method, path, signal, body) {
      requests.push({ method, path, body });
      const url = new URL(path, 'https://k8s.invalid');
      const pathname = decodeURIComponent(url.pathname);
      const createMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods$/.exec(
        pathname,
      );
      if (method === 'POST' && createMatch) {
        if (failCreate) {
          return { status: 500, body: { kind: 'Status', status: 'Failure' } };
        }
        const manifest = structuredClone(body as Record<string, unknown>);
        const metadata = manifest.metadata as Record<string, unknown>;
        const name = metadata.name as string;
        metadata.uid = `pod-uid-${++uidSeq}`;
        if (pods.has(name)) {
          return {
            status: 409,
            body: { kind: 'Status', reason: 'AlreadyExists' },
          };
        }
        manifest.status = {
          phase: podPhaseOverride ?? 'Running',
          containerStatuses: [
            {
              name: 'sandbox',
              ready: true,
              state:
                podPhaseOverride === 'Failed'
                  ? { terminated: { exitCode: 1 } }
                  : { running: { startedAt: new Date().toISOString() } },
            },
          ],
        };
        pods.set(name, manifest);
        return { status: 201, body: structuredClone(manifest) };
      }

      const logMatch =
        /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/log$/.exec(pathname);
      if (method === 'GET' && logMatch) {
        lastLogQuery = url.search;
        return { status: 200, body: 'pod log line 1\n' };
      }

      const itemMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)$/.exec(
        pathname,
      );
      if (itemMatch) {
        const name = itemMatch[2];
        if (method === 'GET') {
          const existing = pods.get(name);
          if (!existing) return { status: 404, body: undefined };
          const copy = structuredClone(existing);
          if (tamperAnnotation) {
            const meta = copy.metadata as Record<string, unknown>;
            const ann = meta.annotations as Record<string, string>;
            ann['happyvertical.com/scope-id'] = 'tampered';
          }
          return { status: 200, body: copy };
        }
        if (method === 'DELETE') {
          if (denyDelete) return { status: 403, body: { status: 'Failure' } };
          pods.delete(name);
          return { status: 200, body: { status: 'Success' } };
        }
      }

      throw new Error(`Unexpected k8s request: ${method} ${path}`);
    },

    async openExec(path, signal): Promise<KubernetesExecSocket> {
      if (failOpenExec) {
        throw new Error('exec transport unavailable');
      }
      if (stallHandshake) {
        if (stallHandshake === 'once') stallHandshake = false;
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }
      const url = new URL(path, 'https://k8s.invalid');
      const commands = url.searchParams.getAll('command');
      execCommands.push(commands);
      const translated = commands.map(translateArg);
      const child: ChildProcessWithoutNullStreams = spawn(
        translated[0],
        translated.slice(1),
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: workspaceDir,
        },
      );
      child.stdin.on('error', () => {});

      const queue: Uint8Array[] = [];
      let closed = false;
      let notify: (() => void) | undefined;
      const pushFrame = (channel: number, data: Uint8Array) => {
        if (closed) return;
        const frame = new Uint8Array(data.byteLength + 1);
        frame[0] = channel;
        frame.set(data, 1);
        queue.push(frame);
        notify?.();
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        notify?.();
      };

      let stdoutDone = false;
      let stderrDone = false;
      let exitCode: number | undefined;
      const maybeEmitStatus = () => {
        if (!stdoutDone || !stderrDone || exitCode === undefined) return;
        const status =
          exitCode === 0
            ? { metadata: {}, status: 'Success' }
            : {
                metadata: {},
                status: 'Failure',
                reason: 'NonZeroExitCode',
                details: {
                  causes: [{ reason: 'ExitCode', message: String(exitCode) }],
                },
              };
        pushFrame(3, Buffer.from(JSON.stringify(status)));
        finish();
      };

      child.stdout.on('data', (chunk: Buffer) => pushFrame(1, chunk));
      child.stderr.on('data', (chunk: Buffer) => pushFrame(2, chunk));
      child.stdout.on('end', () => {
        stdoutDone = true;
        maybeEmitStatus();
      });
      child.stderr.on('end', () => {
        stderrDone = true;
        maybeEmitStatus();
      });
      child.on('close', (code) => {
        exitCode = code ?? 1;
        maybeEmitStatus();
      });

      return {
        protocol: 'v5.channel.k8s.io',
        messages: {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const item = queue.shift();
              if (item) yield item;
              else if (closed) return;
              else {
                await new Promise<void>((res) => {
                  notify = res;
                });
                notify = undefined;
              }
            }
          },
        },
        async send(frame) {
          if (frame[0] === 0) {
            await new Promise<void>((res, rej) => {
              child.stdin.write(frame.subarray(1), (err) =>
                err ? rej(err) : res(),
              );
            });
          } else if (frame[0] === 255 && frame[1] === 0) {
            await new Promise<void>((res) => child.stdin.end(() => res()));
          }
        },
        close() {
          if (child.exitCode === null) child.kill('SIGKILL');
          finish();
        },
      };
    },
  };

  return {
    transport,
    pods,
    requests,
    execCommands,
    get lastLogQuery() {
      return lastLogQuery;
    },
    setFailCreate(value: boolean) {
      failCreate = value;
    },
    setPodPhase(phase: string | undefined) {
      podPhaseOverride = phase;
    },
    setTamperAnnotation(value: boolean) {
      tamperAnnotation = value;
    },
    setDenyDelete(value: boolean) {
      denyDelete = value;
    },
    setStallHandshake(value: boolean | 'once') {
      stallHandshake = value;
    },
    setFailOpenExec(value: boolean) {
      failOpenExec = value;
    },
  };
}

describe('KubernetesSandboxBackend', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function setup(overrides: Partial<KubernetesSandboxOptions> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'hv-k8s-test-'));
    const workspaceDir = join(root, 'workspace');
    const stateDir = join(root, 'state');
    await Promise.all([
      mkdir(workspaceDir, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
    ]);
    tempDirs.push(root);
    const host = createFakeKubernetesHost(workspaceDir, stateDir);
    let allowed = true;
    const options: KubernetesSandboxOptions = {
      transport: host.transport,
      profiles: {
        'node-pod': {
          namespace: 'sandbox-ns',
          image: 'node:22-alpine',
          readOnlyRootFilesystem: true,
        },
      },
      authorize: async (_req, op) => allowed || op === 'stop',
      lifecycleTimeoutMs: 1000,
      pollIntervalMs: 10,
      processTimeoutMs: 5000,
      ...overrides,
    };
    return {
      root,
      workspaceDir,
      stateDir,
      host,
      backend: createKubernetesSandboxBackend(options),
      recreate: () => createKubernetesSandboxBackend(options),
      revoke: () => {
        allowed = false;
      },
    };
  }

  it('creates a hardened Pod spec with non-root securityContext, dropped capabilities, and authorization-bound identity', async () => {
    const { backend, host } = await setup();
    const handle = await backend.start(baseRequest);

    const createReq = host.requests.find((r) => r.method === 'POST');
    expect(createReq).toBeDefined();
    const manifest = createReq!.body as Record<string, any>;
    expect(manifest.kind).toBe('Pod');
    expect(manifest.metadata.name).toMatch(/^hv-sbx-[a-f0-9]{24}$/);
    expect(manifest.metadata.namespace).toBe('sandbox-ns');
    expect(manifest.metadata.annotations['happyvertical.com/handle-id']).toBe(
      handle.id,
    );
    expect(manifest.metadata.annotations['happyvertical.com/scope-id']).toBe(
      baseRequest.scopeId,
    );
    expect(manifest.spec.restartPolicy).toBe('Never');
    expect(manifest.spec.automountServiceAccountToken).toBe(false);
    expect(manifest.spec.enableServiceLinks).toBe(false);
    expect(manifest.spec.hostNetwork).toBe(false);
    expect(manifest.spec.hostPID).toBe(false);
    expect(manifest.spec.hostIPC).toBe(false);
    expect(manifest.spec.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    const container = manifest.spec.containers[0];
    expect(container.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(JSON.stringify(manifest)).not.toContain(baseRequest.credentialRef!);
    expect(JSON.stringify(manifest)).not.toContain(baseRequest.workspaceRef);

    await backend.stop(handle);
    expect(host.pods.size).toBe(0);
  });

  it('fetches bounded diagnostic logs and deletes Pod when Pod fails to become Running', async () => {
    const { backend, host } = await setup();
    host.setPodPhase('Failed');
    await expect(backend.start(baseRequest)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(host.lastLogQuery).toContain('limitBytes=65536');
    expect(host.lastLogQuery).toContain('tailLines=50');
    expect(host.pods.size).toBe(0);
  });

  it('kills only foreground exec on timeout while preserving background servers inside Pod', async () => {
    const { backend, stateDir } = await setup({ processTimeoutMs: 5000 });
    const handle = await backend.start(baseRequest);

    const bg = await backend.exec(handle, {
      executable: '/bin/sh',
      argv: [
        '-c',
        `nohup sleep 30 >/dev/null 2>&1 & pid=$!; printf '%s' "$pid" > "${stateDir}/k8s-bg.pid"; echo "$pid"`,
      ],
    });
    expect(bg.exitCode).toBe(0);
    const bgPid = Number(Buffer.from(bg.stdout).toString('utf8').trim());
    expect(bgPid).toBeGreaterThan(0);

    try {
      await expect(
        backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'sleep 30'],
          timeoutMs: 80,
        }),
      ).rejects.toMatchObject({ code: 'timeout' });

      expect(await backend.status(handle)).toBe('running');
      const checkBg = await backend.exec(handle, {
        executable: '/bin/sh',
        argv: ['-c', `kill -0 ${bgPid}`],
      });
      expect(checkBg.exitCode).toBe(0);
    } finally {
      try {
        process.kill(bgPid, 'SIGKILL');
      } catch {
        /* ignore */
      }
      await backend.stop(handle);
    }
  });

  it('confines file I/O against symlink escapes and enforces maxBytes', async () => {
    const { backend, root, workspaceDir } = await setup();
    const handle = await backend.start(baseRequest);

    const outside = join(root, 'host-secret.txt');
    await writeFile(outside, 'secret-data');
    await symlink(outside, join(workspaceDir, 'escape.txt'));

    await expect(backend.readFile(handle, 'escape.txt')).rejects.toMatchObject({
      code: 'denied',
    });
    await expect(
      backend.writeFile(handle, 'escape.txt', Buffer.from('nope')),
    ).rejects.toMatchObject({ code: 'denied' });
    expect(await readFile(outside, 'utf8')).toBe('secret-data');

    await backend.writeFile(handle, 'dir/ok.txt', Buffer.from('hello-k8s'));
    expect(
      Buffer.from(await backend.readFile(handle, 'dir/ok.txt', 32)).toString(),
    ).toBe('hello-k8s');
    await expect(
      backend.readFile(handle, 'dir/ok.txt', 4),
    ).rejects.toMatchObject({ code: 'output-limit' });

    await backend.stop(handle);
  });

  it('rejects tampered Pod annotations and handles denied stop cleanup fail-closed', async () => {
    const { backend, host } = await setup();
    const handle = await backend.start(baseRequest);

    host.setTamperAnnotation(true);
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    host.setTamperAnnotation(false);

    host.setDenyDelete(true);
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    host.setDenyDelete(false);

    await backend.stop(handle);
    expect(await backend.status(handle)).toBe('stopped');
  });

  it('releases foreground lock if exec handshake stalls and times out', async () => {
    const { backend, host } = await setup({ lifecycleTimeoutMs: 2000 });
    const handle = await backend.start(baseRequest);
    host.setStallHandshake('once');
    await expect(
      backend.openProcess(handle, {
        executable: 'echo',
        argv: ['hi'],
        timeoutMs: 80,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
    // Subsequent exec succeeds because cleanup confirmed termination and released lock.
    const res = await backend.exec(handle, {
      executable: 'echo',
      argv: ['recovered'],
    });
    expect(Buffer.from(res.stdout).toString().trim()).toBe('recovered');
    await backend.stop(handle);
  });

  it('rejects stale profile reconciliation and settles wait() on journal release failure', async () => {
    const first = await setup();
    const h1 = await first.backend.start(baseRequest);
    const second = createKubernetesSandboxBackend({
      transport: first.host.transport,
      profiles: {
        'node-pod': {
          namespace: 'sandbox-ns',
          image: 'node:22-alpine',
          readOnlyRootFilesystem: false,
        },
      },
      authorize: async () => true,
    });
    await expect(second.start(baseRequest)).rejects.toMatchObject({
      code: 'denied',
    });
    await first.backend.stop(h1);

    let failRelease = false;
    const records = new Map<string, any>();
    const flaky = await setup({
      journal: {
        async withLock(id, action) {
          if (failRelease) throw new Error('custody failed');
          return action(structuredClone(records.get(id)), async (rec) => {
            records.set(id, structuredClone(rec));
          });
        },
      },
    });
    const hFlaky = await flaky.backend.start(baseRequest);
    const proc = await flaky.backend.openProcess(hFlaky, {
      executable: '/bin/sh',
      argv: ['-c', 'sleep 0.05'],
    });
    failRelease = true;
    await expect(proc.wait()).rejects.toMatchObject({ code: 'cleanup' });
    failRelease = false;
    await flaky.backend.stop(hFlaky);

    // If handshake fails AND cleanup exec fails, processPending must stay true until Pod is stopped.
    const failCleanup = await setup({ lifecycleTimeoutMs: 50 });
    const hFail = await failCleanup.backend.start(baseRequest);
    failCleanup.host.setFailOpenExec(true);
    await expect(
      failCleanup.backend.openProcess(hFail, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'cleanup' });
    failCleanup.host.setFailOpenExec(false);
    await expect(
      failCleanup.backend.openProcess(hFail, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await failCleanup.backend.stop(hFail);
    expect(await failCleanup.backend.status(hFail)).toBe('stopped');
  });
});
