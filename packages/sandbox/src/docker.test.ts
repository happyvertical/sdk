import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDockerCliRunner,
  createDockerSandboxBackend,
  type DockerRunner,
  type DockerSandboxOptions,
  type DockerSpawnedProcess,
} from './docker.js';
import type { SandboxStartRequest } from './types.js';

const baseRequest: SandboxStartRequest = {
  scopeId: 'scope-docker-1',
  idempotencyKey: 'attempt-docker-1',
  imageRef: 'node-sandbox',
  workspaceRef: 'ws-1',
  credentialRef: 'cred-1',
};

function createFakeDockerHost(workspaceDir: string, stateDir: string) {
  const runCalls: string[][] = [];
  const spawnCalls: string[][] = [];
  let failDaemonSocket = false;
  let containerIdSeq = 0;

  const containers = new Map<
    string,
    {
      id: string;
      labels: Record<string, string>;
      running: boolean;
      args: string[];
    }
  >();
  let failRun = false;
  let stallInspect = false;
  let failRm = false;
  let tamperLabels = false;

  const translateArg = (arg: string) => {
    if (arg === workspaceDir || arg.startsWith(`${workspaceDir}/`)) return arg;
    if (arg === '/workspace') return workspaceDir;
    if (arg.startsWith('/workspace/')) {
      return `${workspaceDir}${arg.slice('/workspace'.length)}`;
    }
    return arg;
  };

  const runner: DockerRunner = {
    async run(args, options) {
      runCalls.push([...args]);
      const cmd = args[0];
      if (cmd === 'run') {
        if (failRun) {
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from('daemon error'),
          };
        }
        const nameIdx = args.indexOf('--name');
        const name = args[nameIdx + 1];
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--label' && i + 1 < args.length) {
            const eq = args[i + 1].indexOf('=');
            labels[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
          }
        }
        containers.set(name, {
          id: `cid-${++containerIdSeq}`,
          labels,
          running: true,
          args: [...args],
        });
        return {
          exitCode: 0,
          stdout: Buffer.from(`${name}\n`),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'inspect') {
        if (failDaemonSocket) {
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from(
              'Cannot connect to the Docker daemon at unix:///var/run/docker.sock: no such file or directory',
            ),
          };
        }
        if (stallInspect) {
          return new Promise<never>((_resolve, reject) => {
            options.signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          });
        }
        const name = args[args.length - 1];
        const entry = containers.get(name);
        if (!entry) {
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from(`Error: No such object: ${name}`),
          };
        }
        const labels = tamperLabels
          ? {
              ...entry.labels,
              'com.happyvertical.sandbox.scope_id': 'tampered',
            }
          : entry.labels;
        return {
          exitCode: 0,
          stdout: Buffer.from(
            JSON.stringify([
              {
                Id: entry.id,
                Name: `/${name}`,
                State: {
                  Running: entry.running,
                  Dead: false,
                  Status: 'running',
                },
                Config: { Labels: labels },
              },
            ]),
          ),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'rm') {
        if (failRm) {
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from('permission denied'),
          };
        }
        const name = args[args.length - 1];
        containers.delete(name);
        return {
          exitCode: 0,
          stdout: Buffer.from(name),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'exec') {
        const execArgs = args.slice(2).map(translateArg);
        const child = spawn(execArgs[0], execArgs.slice(1), {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: workspaceDir,
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => out.push(c));
        child.stderr.on('data', (c: Buffer) => err.push(c));
        child.stdin.end(options.stdin);
        return new Promise((resolveRun) => {
          child.on('close', (code) =>
            resolveRun({
              exitCode: code ?? 1,
              stdout: new Uint8Array(Buffer.concat(out)),
              stderr: new Uint8Array(Buffer.concat(err)),
            }),
          );
        });
      }
      throw new Error(`Unexpected docker command: ${args.join(' ')}`);
    },

    async spawn(args): Promise<DockerSpawnedProcess> {
      spawnCalls.push([...args]);
      const name = args[2];
      if (!containers.has(name)) {
        throw new Error(`missing container ${name}`);
      }
      const execArgs = args.slice(3).map(translateArg);
      const child: ChildProcessWithoutNullStreams = spawn(
        execArgs[0],
        execArgs.slice(1),
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: workspaceDir,
        },
      );
      child.stdin.on('error', () => {});
      const exit = new Promise<number>((resolveExit) => {
        child.on('close', (code) => resolveExit(code ?? 1));
      });
      return {
        stdout: child.stdout as AsyncIterable<Uint8Array>,
        stderr: child.stderr as AsyncIterable<Uint8Array>,
        exit,
        async writeInput(bytes) {
          await new Promise<void>((res, rej) => {
            child.stdin.write(bytes, (err) => (err ? rej(err) : res()));
          });
        },
        async closeInput() {
          await new Promise<void>((res) => child.stdin.end(() => res()));
        },
        kill(sig) {
          try {
            child.kill(sig ?? 'SIGKILL');
          } catch {
            /* ignore */
          }
        },
      };
    },
  };

  return {
    runner,
    runCalls,
    spawnCalls,
    containers,
    setFailRun(value: boolean) {
      failRun = value;
    },
    setStallInspect(value: boolean) {
      stallInspect = value;
    },
    setFailRm(value: boolean) {
      failRm = value;
    },
    setTamperLabels(value: boolean) {
      tamperLabels = value;
    },
    setFailDaemonSocket(value: boolean) {
      failDaemonSocket = value;
    },
  };
}

describe('DockerSandboxBackend', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function setup(overrides: Partial<DockerSandboxOptions> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'hv-docker-test-'));
    const workspaceDir = join(root, 'workspace');
    const stateDir = join(root, 'state');
    await Promise.all([
      import('node:fs/promises').then((fs) =>
        fs.mkdir(workspaceDir, { recursive: true }),
      ),
      import('node:fs/promises').then((fs) =>
        fs.mkdir(stateDir, { recursive: true }),
      ),
    ]);
    tempDirs.push(root);
    const host = createFakeDockerHost(workspaceDir, stateDir);
    let allowed = true;
    const options: DockerSandboxOptions = {
      runner: host.runner,
      profiles: {
        'node-sandbox': {
          image: 'node:22-alpine',
          workspaceRoot: '/workspace',
          execStateDir: '/tmp',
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
      backend: createDockerSandboxBackend(options),
      recreate: () => createDockerSandboxBackend(options),
      revoke: () => {
        allowed = false;
      },
    };
  }

  it('launches hardened containers with no egress, dropped caps, non-root user, resource caps, and zero host secrets', async () => {
    const { backend, host } = await setup();
    const handle = await backend.start(baseRequest);
    const runArgs = host.runCalls.find((args) => args[0] === 'run');
    expect(runArgs).toBeDefined();
    expect(runArgs).toContain('--network');
    expect(runArgs![runArgs!.indexOf('--network') + 1]).toBe('none');
    expect(runArgs).toContain('--cap-drop');
    expect(runArgs![runArgs!.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(runArgs).toContain('--security-opt');
    expect(runArgs![runArgs!.indexOf('--security-opt') + 1]).toBe(
      'no-new-privileges',
    );
    expect(runArgs).toContain('--user');
    expect(runArgs![runArgs!.indexOf('--user') + 1]).toBe('65532:65532');
    expect(runArgs).toContain('--memory');
    expect(runArgs).toContain('--cpus');
    expect(runArgs).toContain('--pids-limit');
    expect(runArgs).not.toContain('--env');
    expect(runArgs).not.toContain('-e');
    expect(runArgs!.join(' ')).not.toContain(baseRequest.credentialRef!);
    expect(runArgs!.join(' ')).not.toContain(baseRequest.workspaceRef);
    await backend.stop(handle);
    expect(host.containers.size).toBe(0);
  });

  it('enforces operator egress opt-in, non-root user, and safe workspace mounts', async () => {
    const { backend: deniedEgress } = await setup({
      profiles: {
        'node-sandbox': { image: 'alpine:3.20', network: 'bridge' },
      },
    });
    await expect(deniedEgress.start(baseRequest)).rejects.toMatchObject({
      code: 'denied',
    });

    const { backend: allowedEgress, host: egressHost } = await setup({
      profiles: {
        'node-sandbox': {
          image: 'alpine:3.20',
          network: 'bridge',
          allowEgress: true,
          readOnlyRootfs: true,
        },
      },
    });
    const h = await allowedEgress.start(baseRequest);
    const runArgs = egressHost.runCalls.find((args) => args[0] === 'run')!;
    expect(runArgs[runArgs.indexOf('--network') + 1]).toBe('bridge');
    expect(runArgs).toContain('--read-only');
    await allowedEgress.stop(h);

    const { backend: rootUser } = await setup({
      profiles: { 'node-sandbox': { image: 'alpine:3.20', user: '0:0' } },
    });
    await expect(rootUser.start(baseRequest)).rejects.toMatchObject({
      code: 'invalid',
    });

    const { backend: uidOnlyWithTmpfs } = await setup({
      profiles: { 'node-sandbox': { image: 'node:22-alpine', user: '1000' } },
    });
    await expect(uidOnlyWithTmpfs.start(baseRequest)).rejects.toMatchObject({
      code: 'invalid',
    });

    const { backend: namedUserWithTmpfs } = await setup({
      profiles: { 'node-sandbox': { image: 'node:22-alpine', user: 'node' } },
    });
    await expect(namedUserWithTmpfs.start(baseRequest)).rejects.toMatchObject({
      code: 'invalid',
    });

    const { backend: namedUserNoTmpfs } = await setup({
      profiles: {
        'node-sandbox': {
          image: 'node:22-alpine',
          user: 'node',
          workspaceTmpfs: false,
        },
      },
    });
    const hNamed = await namedUserNoTmpfs.start(baseRequest);
    await namedUserNoTmpfs.stop(hNamed);

    const { backend: sockMount } = await setup({
      resolveWorkspace: () => ({
        type: 'bind',
        source: '/var/run/docker.sock',
      }),
    });
    await expect(sockMount.start(baseRequest)).rejects.toMatchObject({
      code: 'denied',
    });
  });

  it('kills only the foreground exec on timeout while leaving background processes alive', async () => {
    const { backend, stateDir } = await setup({ processTimeoutMs: 5000 });
    const handle = await backend.start(baseRequest);

    // Start a detached background process inside the sandbox in exec #1.
    const bg = await backend.exec(handle, {
      executable: '/bin/sh',
      argv: [
        '-c',
        `nohup sleep 30 >/dev/null 2>&1 & pid=$!; printf '%s' "$pid" > "${stateDir}/bg.pid"; echo "$pid"`,
      ],
    });
    expect(bg.exitCode).toBe(0);
    const bgPid = Number(Buffer.from(bg.stdout).toString('utf8').trim());
    expect(bgPid).toBeGreaterThan(0);

    try {
      // Timed-out foreground exec #2 must fail with timeout WITHOUT stopping sandbox or killing bgPid.
      await expect(
        backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'sleep 30'],
          timeoutMs: 80,
        }),
      ).rejects.toMatchObject({ code: 'timeout' });

      expect(await backend.status(handle)).toBe('running');

      // Background process from exec #1 is still alive!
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

  it('confines readFile and writeFile against path traversal and symlink escapes', async () => {
    const { backend, root, workspaceDir } = await setup();
    const handle = await backend.start(baseRequest);

    const secretOutside = join(root, 'outside-secret.txt');
    await writeFile(secretOutside, 'top-secret');
    await symlink(secretOutside, join(workspaceDir, 'leak.txt'));

    await expect(backend.readFile(handle, 'leak.txt')).rejects.toMatchObject({
      code: 'denied',
    });
    await expect(
      backend.writeFile(handle, 'leak.txt', Buffer.from('overwrite')),
    ).rejects.toMatchObject({ code: 'denied' });
    expect(await readFile(secretOutside, 'utf8')).toBe('top-secret');

    await backend.writeFile(
      handle,
      'nested/data.bin',
      new Uint8Array([1, 2, 3, 4, 5]),
    );
    const readBack = await backend.readFile(handle, 'nested/data.bin', 10);
    expect(Array.from(readBack)).toEqual([1, 2, 3, 4, 5]);
    await expect(
      backend.readFile(handle, 'nested/data.bin', 3),
    ).rejects.toMatchObject({ code: 'output-limit' });

    await backend.stop(handle);
  });

  it('cleans up container on start failure and rejects tampered labels', async () => {
    const { backend, host } = await setup();
    host.setFailRun(true);
    await expect(backend.start(baseRequest)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(host.containers.size).toBe(0);

    host.setFailRun(false);
    const handle = await backend.start({
      ...baseRequest,
      idempotencyKey: 'attempt-docker-2',
    });
    host.setTamperLabels(true);
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    host.setTamperLabels(false);
    host.setFailRm(true);
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'cleanup',
    });
    host.setFailRm(false);
    await backend.stop(handle);
    expect(await backend.status(handle)).toBe('stopped');
  });

  it('rejects daemon socket errors during stop, stale profile reconciliation, and settles wait() on journal release failure', async () => {
    const { backend, host } = await setup();
    const handle = await backend.start(baseRequest);
    host.setFailDaemonSocket(true);
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'cleanup',
    });
    host.setFailDaemonSocket(false);
    await backend.stop(handle);

    // Changing profile behind same imageRef must not adopt an old live container.
    const first = await setup();
    const h1 = await first.backend.start(baseRequest);
    const second = createDockerSandboxBackend({
      runner: first.host.runner,
      profiles: {
        'node-sandbox': {
          image: 'node:22-alpine',
          workspaceRoot: '/workspace',
          cpus: '2',
        },
      },
      authorize: async () => true,
    });
    await expect(second.start(baseRequest)).rejects.toMatchObject({
      code: 'denied',
    });
    await first.backend.stop(h1);

    // Failing journal lock release after normal exit rejects wait() with 'cleanup' instead of hanging.
    let failRelease = false;
    const records = new Map<string, any>();
    const flaky = await setup({
      journal: {
        async withLock(id, action) {
          if (failRelease) throw new Error('disk full');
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

    // Workload args containing 'hv-kill' must still be cleanly cancellable immediately.
    const cancelHost = await setup();
    const hCancel = await cancelHost.backend.start(baseRequest);
    const pCancel = await cancelHost.backend.openProcess(hCancel, {
      executable: '/bin/sh',
      argv: ['-c', 'echo hv-kill >/dev/null; sleep 30'],
    });
    await pCancel.cancel();
    await expect(pCancel.wait()).rejects.toMatchObject({ code: 'cancelled' });
    expect(await cancelHost.backend.status(hCancel)).toBe('running');
    await cancelHost.backend.stop(hCancel);

    // Forced-kill timer in createDockerCliRunner must survive rejection and SIGKILL SIGTERM-ignoring children.
    const pidFile = join(cancelHost.stateDir, 'sigterm-ignore.pid');
    const cliRunner = createDockerCliRunner({ executable: process.execPath });
    const abortCtrl = new AbortController();
    const timer = setTimeout(() => abortCtrl.abort(), 50);
    await expect(
      cliRunner.run(
        [
          '-e',
          'const fs=require("fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000);',
          pidFile,
        ],
        { signal: abortCtrl.signal },
      ),
    ).rejects.toMatchObject({ code: 'timeout' });
    clearTimeout(timer);
    const leakedPid = Number(await readFile(pidFile, 'utf8'));
    expect(leakedPid).toBeGreaterThan(0);
    await new Promise<void>((res) => setTimeout(res, 250));
    expect(() => process.kill(leakedPid, 0)).toThrow();
  });

  const liveDockerImage = process.env.SANDBOX_DOCKER_TEST_IMAGE;
  it.skipIf(!liveDockerImage)(
    'runs against real Docker daemon when SANDBOX_DOCKER_TEST_IMAGE is set',
    async () => {
      const backend = createDockerSandboxBackend({
        runner: createDockerCliRunner(),
        profiles: {
          live: {
            image: liveDockerImage!,
            workspaceRoot: '/workspace',
            readOnlyRootfs: true,
          },
        },
        authorize: async () => true,
      });
      const req: SandboxStartRequest = {
        scopeId: 'live-scope',
        idempotencyKey: `live-${Date.now()}`,
        imageRef: 'live',
        workspaceRef: 'ws',
      };
      const handle = await backend.start(req);
      try {
        const bg = await backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'],
        });
        const bgPid = Number(Buffer.from(bg.stdout).toString().trim());
        expect(bgPid).toBeGreaterThan(0);

        await expect(
          backend.exec(handle, {
            executable: '/bin/sh',
            argv: ['-c', 'sleep 30'],
            timeoutMs: 150,
          }),
        ).rejects.toMatchObject({ code: 'timeout' });

        const alive = await backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', `kill -0 ${bgPid}`],
        });
        expect(alive.exitCode).toBe(0);

        const hasPython = await backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'command -v python3 >/dev/null 2>&1'],
        });
        if (hasPython.exitCode === 0) {
          await backend.writeFile(
            handle,
            'hello.txt',
            Buffer.from('docker-ok'),
          );
          const bytes = await backend.readFile(handle, 'hello.txt');
          expect(Buffer.from(bytes).toString()).toBe('docker-ok');
        } else {
          await expect(
            backend.writeFile(handle, 'hello.txt', Buffer.from('docker-ok')),
          ).rejects.toMatchObject({ code: 'unavailable' });
        }
      } finally {
        await backend.stop(handle);
      }
    },
  );
});
