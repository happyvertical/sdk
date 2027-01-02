import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDockerSandboxBackend,
  type DockerRunner,
  type DockerSpawnedProcess,
} from './docker.js';
import {
  createKubernetesSandboxBackend,
  type KubernetesExecSocket,
  type KubernetesTransport,
} from './kubernetes.js';
import { createNomadSandboxBackend } from './nomad.js';
import type {
  NomadExecSocket,
  NomadSandboxJournal,
  NomadSandboxRecord,
  NomadTransport,
} from './nomad-types.js';
import { createInMemorySandboxJournal } from './shared.js';
import type { SandboxBackend, SandboxStartRequest } from './types.js';

type BackendKind = 'nomad' | 'docker' | 'kubernetes';

interface ContractHarness {
  kind: BackendKind;
  supportsForegroundOnlyTimeout: boolean;
  backend: SandboxBackend;
  request: SandboxStartRequest;
  revoke(): void;
  failNextStart(): void;
  dispose(): Promise<void>;
}

function createLocalExecEnv(workspaceDir: string, stateDir: string) {
  const translateArg = (arg: string) => {
    if (arg === workspaceDir || arg.startsWith(`${workspaceDir}/`)) return arg;
    if (arg === '/workspace') return workspaceDir;
    if (arg.startsWith('/workspace/')) {
      return `${workspaceDir}${arg.slice('/workspace'.length)}`;
    }
    return arg;
  };
  const bgPids = new Set<number>();

  const spawnCommand = (argv: readonly string[], cwd: string) => {
    const translated = argv.map(translateArg);
    return spawn(translated[0], translated.slice(1), {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
    });
  };

  return {
    spawnCommand,
    trackPid(pid: number) {
      if (Number.isSafeInteger(pid) && pid > 0) bgPids.add(pid);
    },
    cleanup() {
      for (const pid of bgPids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
      bgPids.clear();
    },
  };
}

async function createNomadHarness(
  workspaceDir: string,
  stateDir: string,
): Promise<ContractHarness> {
  const namespace = 'contract-ns';
  const parentJobId = 'contract-parent';
  const jobId = `${parentJobId}/dispatch-1`;
  const allocationId = '12345678-1234-1234-1234-123456789abc';
  const request: SandboxStartRequest = {
    scopeId: 'contract-scope',
    idempotencyKey: 'contract-attempt-1',
    imageRef: 'contract-profile',
    workspaceRef: 'contract-ws',
    credentialRef: 'contract-cred',
  };
  const helperExecutable = '/usr/bin/contract-helper';

  let allowed = true;
  let failStart = false;
  let job: Record<string, unknown> | undefined;
  const localEnv = createLocalExecEnv(workspaceDir, stateDir);
  const activeChildren = new Set<ChildProcessWithoutNullStreams>();

  const transport: NomadTransport = {
    async request(method, path, _signal, body) {
      const url = new URL(path, 'https://nomad.invalid');
      const pathname = decodeURIComponent(url.pathname);
      if (method === 'POST' && pathname === `/v1/job/${parentJobId}/dispatch`) {
        if (failStart) {
          failStart = false;
          throw new Error('dispatch failed');
        }
        job = {
          ID: jobId,
          Namespace: namespace,
          ParentID: parentJobId,
          Dispatched: true,
          Stop: false,
          Meta: (body as { Meta: Record<string, string> }).Meta,
        };
        return { status: 200, body: { DispatchedJobID: jobId } };
      }
      if (method === 'GET' && pathname === '/v1/jobs') {
        return {
          status: 200,
          body: job ? [{ ID: jobId, Namespace: namespace }] : [],
        };
      }
      if (method === 'GET' && pathname === `/v1/job/${jobId}`) {
        return { status: job ? 200 : 404, body: job };
      }
      if (method === 'GET' && pathname === `/v1/job/${jobId}/allocations`) {
        return {
          status: 200,
          body: job
            ? [
                {
                  ID: allocationId,
                  Namespace: namespace,
                  JobID: jobId,
                  Job: job,
                  TaskGroup: 'worker',
                  DesiredStatus: job.Stop ? 'stop' : 'run',
                  ClientStatus: job.Stop ? 'complete' : 'running',
                  TaskStates: {
                    worker: { State: job.Stop ? 'dead' : 'running' },
                  },
                },
              ]
            : [],
        };
      }
      if (method === 'GET' && pathname === `/v1/allocation/${allocationId}`) {
        return {
          status: job ? 200 : 404,
          body: job
            ? {
                ID: allocationId,
                Namespace: namespace,
                JobID: jobId,
                Job: job,
                TaskGroup: 'worker',
                DesiredStatus: job.Stop ? 'stop' : 'run',
                ClientStatus: job.Stop ? 'complete' : 'running',
                TaskStates: {
                  worker: { State: job.Stop ? 'dead' : 'running' },
                },
              }
            : undefined,
        };
      }
      if (method === 'DELETE' && pathname === `/v1/job/${jobId}`) {
        if (job) job.Stop = true;
        for (const child of activeChildren) {
          if (child.exitCode === null) child.kill('SIGKILL');
        }
        return { status: 200, body: {} };
      }
      throw new Error(`Unexpected nomad request: ${method} ${pathname}`);
    },

    async openExec(path): Promise<NomadExecSocket> {
      const url = new URL(path, 'https://nomad.invalid');
      const command = JSON.parse(url.searchParams.get('command')!) as string[];
      let execArgv = command;
      let execCwd = workspaceDir;
      if (command[0] === helperExecutable) {
        if (command[1] === 'exec') {
          execCwd = join(workspaceDir, command[2]);
          execArgv = command.slice(3);
        } else if (command[1] === 'read') {
          execArgv = ['cat', '--', join(workspaceDir, command[2])];
        } else if (command[1] === 'write') {
          execArgv = [
            '/bin/sh',
            '-c',
            'mkdir -p "$(dirname "$1")" && cat > "$1"',
            'hv-helper-write',
            join(workspaceDir, command[2]),
          ];
        }
      }

      const child = spawn(execArgv[0], execArgv.slice(1), {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: execCwd,
      });
      activeChildren.add(child);
      child.stdin.on('error', () => {});
      child.on('error', () => {
        if (exitCode === undefined) {
          exitCode = 127;
          stdoutDone = true;
          stderrDone = true;
          maybeFinish();
        }
      });

      const queue: string[] = [];
      let closed = false;
      let notify: (() => void) | undefined;
      const emit = (frame: object) => {
        if (closed) return;
        queue.push(JSON.stringify(frame));
        notify?.();
      };
      const close = () => {
        if (closed) return;
        closed = true;
        activeChildren.delete(child);
        if (child.exitCode === null) child.kill('SIGKILL');
        notify?.();
      };

      let stdoutDone = false;
      let stderrDone = false;
      let exitCode: number | undefined;
      const maybeFinish = () => {
        if (!stdoutDone || !stderrDone || exitCode === undefined) return;
        emit({ exited: true, result: { exit_code: exitCode } });
        close();
      };

      child.stdout.on('data', (bytes: Buffer) =>
        emit({ stdout: { data: bytes.toString('base64') } }),
      );
      child.stderr.on('data', (bytes: Buffer) =>
        emit({ stderr: { data: bytes.toString('base64') } }),
      );
      child.stdout.on('end', () => {
        emit({ stdout: { close: true } });
        stdoutDone = true;
        maybeFinish();
      });
      child.stderr.on('end', () => {
        emit({ stderr: { close: true } });
        stderrDone = true;
        maybeFinish();
      });
      child.on('close', (code) => {
        exitCode = code ?? 1;
        maybeFinish();
      });

      return {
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
        async send(raw) {
          const frame = JSON.parse(raw) as {
            stdin?: { data?: string; close?: boolean };
          };
          if (frame.stdin?.data) {
            await new Promise<void>((res, rej) => {
              child.stdin.write(
                Buffer.from(frame.stdin!.data!, 'base64'),
                (err) => (err ? rej(err) : res()),
              );
            });
          }
          if (frame.stdin?.close) {
            await new Promise<void>((res) => child.stdin.end(() => res()));
          }
        },
        close,
      };
    },
  };

  const journal =
    createInMemorySandboxJournal<NomadSandboxRecord>() as NomadSandboxJournal;
  const backend = createNomadSandboxBackend({
    transport,
    journal,
    profiles: {
      'contract-profile': {
        namespace,
        parentJobId,
        taskGroup: 'worker',
        task: 'worker',
        workspaceRoot: '/workspace',
        helperExecutable,
      },
    },
    authorize: async (_req, op) => allowed || op === 'stop',
    pollIntervalMs: 5,
    lifecycleTimeoutMs: 1000,
    processTimeoutMs: 5000,
    maxBufferedBytes: 512,
    heartbeatIntervalMs: 5000,
  });

  return {
    kind: 'nomad',
    supportsForegroundOnlyTimeout: false,
    backend,
    request,
    revoke() {
      allowed = false;
    },
    failNextStart() {
      failStart = true;
    },
    async dispose() {
      localEnv.cleanup();
      for (const child of activeChildren) {
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    },
  };
}

async function createDockerHarness(
  workspaceDir: string,
  stateDir: string,
): Promise<ContractHarness> {
  const request: SandboxStartRequest = {
    scopeId: 'contract-scope',
    idempotencyKey: 'contract-attempt-1',
    imageRef: 'contract-profile',
    workspaceRef: 'contract-ws',
    credentialRef: 'contract-cred',
  };
  let allowed = true;
  let failStart = false;
  const containers = new Map<string, Record<string, string>>();
  const localEnv = createLocalExecEnv(workspaceDir, stateDir);

  const runner: DockerRunner = {
    async run(args, options) {
      const cmd = args[0];
      if (cmd === 'run') {
        if (failStart) {
          failStart = false;
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from('failed run'),
          };
        }
        const name = args[args.indexOf('--name') + 1];
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--label') {
            const eq = args[i + 1].indexOf('=');
            labels[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
          }
        }
        containers.set(name, labels);
        return {
          exitCode: 0,
          stdout: Buffer.from(name),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'inspect') {
        const name = args[args.length - 1];
        const labels = containers.get(name);
        if (!labels) {
          return {
            exitCode: 1,
            stdout: new Uint8Array(),
            stderr: Buffer.from(`No such object: ${name}`),
          };
        }
        return {
          exitCode: 0,
          stdout: Buffer.from(
            JSON.stringify([
              {
                Id: `cid-${name}`,
                State: { Running: true, Dead: false, Status: 'running' },
                Config: { Labels: labels },
              },
            ]),
          ),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'rm') {
        containers.delete(args[args.length - 1]);
        return {
          exitCode: 0,
          stdout: new Uint8Array(),
          stderr: new Uint8Array(),
        };
      }
      if (cmd === 'exec') {
        const child = localEnv.spawnCommand(args.slice(2), workspaceDir);
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => out.push(c));
        child.stderr.on('data', (c: Buffer) => err.push(c));
        child.stdin.end(options.stdin);
        return new Promise((res) => {
          child.on('close', (code) =>
            res({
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
      const child = localEnv.spawnCommand(args.slice(3), workspaceDir);
      child.stdin.on('error', () => {});
      return {
        stdout: child.stdout as AsyncIterable<Uint8Array>,
        stderr: child.stderr as AsyncIterable<Uint8Array>,
        exit: new Promise<number>((res) =>
          child.on('close', (c) => res(c ?? 1)),
        ),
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

  const backend = createDockerSandboxBackend({
    runner,
    profiles: {
      'contract-profile': {
        image: 'alpine:3.20',
        workspaceRoot: '/workspace',
        execStateDir: '/tmp',
      },
    },
    authorize: async (_req, op) => allowed || op === 'stop',
    lifecycleTimeoutMs: 1000,
    pollIntervalMs: 5,
    processTimeoutMs: 5000,
    maxBufferedBytes: 512,
  });

  return {
    kind: 'docker',
    supportsForegroundOnlyTimeout: true,
    backend,
    request,
    revoke() {
      allowed = false;
    },
    failNextStart() {
      failStart = true;
    },
    async dispose() {
      localEnv.cleanup();
    },
  };
}

async function createKubernetesHarness(
  workspaceDir: string,
  stateDir: string,
): Promise<ContractHarness> {
  const request: SandboxStartRequest = {
    scopeId: 'contract-scope',
    idempotencyKey: 'contract-attempt-1',
    imageRef: 'contract-profile',
    workspaceRef: 'contract-ws',
    credentialRef: 'contract-cred',
  };
  let allowed = true;
  let failStart = false;
  const pods = new Map<string, Record<string, unknown>>();
  const localEnv = createLocalExecEnv(workspaceDir, stateDir);

  const transport: KubernetesTransport = {
    async request(method, path, _signal, body) {
      const url = new URL(path, 'https://k8s.invalid');
      const pathname = decodeURIComponent(url.pathname);
      if (
        method === 'POST' &&
        pathname === '/api/v1/namespaces/contract-ns/pods'
      ) {
        if (failStart) {
          failStart = false;
          return { status: 500, body: { status: 'Failure' } };
        }
        const manifest = structuredClone(body as Record<string, unknown>);
        const metadata = manifest.metadata as Record<string, unknown>;
        const name = metadata.name as string;
        metadata.uid = `uid-${name}`;
        manifest.status = {
          phase: 'Running',
          containerStatuses: [
            { name: 'sandbox', ready: true, state: { running: {} } },
          ],
        };
        pods.set(name, manifest);
        return { status: 201, body: structuredClone(manifest) };
      }
      const item = /^\/api\/v1\/namespaces\/contract-ns\/pods\/([^/]+)$/.exec(
        pathname,
      );
      if (item) {
        if (method === 'GET') {
          const found = pods.get(item[1]);
          return found
            ? { status: 200, body: structuredClone(found) }
            : { status: 404, body: undefined };
        }
        if (method === 'DELETE') {
          pods.delete(item[1]);
          return { status: 200, body: { status: 'Success' } };
        }
      }
      throw new Error(`Unexpected k8s request: ${method} ${path}`);
    },

    async openExec(path): Promise<KubernetesExecSocket> {
      const url = new URL(path, 'https://k8s.invalid');
      const commands = url.searchParams.getAll('command');
      const child = localEnv.spawnCommand(commands, workspaceDir);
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
      const maybeFinish = () => {
        if (!stdoutDone || !stderrDone || exitCode === undefined) return;
        const status =
          exitCode === 0
            ? { status: 'Success' }
            : {
                status: 'Failure',
                reason: 'NonZeroExitCode',
                details: {
                  causes: [{ reason: 'ExitCode', message: String(exitCode) }],
                },
              };
        pushFrame(3, Buffer.from(JSON.stringify(status)));
        finish();
      };
      child.stdout.on('data', (c: Buffer) => pushFrame(1, c));
      child.stderr.on('data', (c: Buffer) => pushFrame(2, c));
      child.stdout.on('end', () => {
        stdoutDone = true;
        maybeFinish();
      });
      child.stderr.on('end', () => {
        stderrDone = true;
        maybeFinish();
      });
      child.on('close', (code) => {
        exitCode = code ?? 1;
        maybeFinish();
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

  const backend = createKubernetesSandboxBackend({
    transport,
    profiles: {
      'contract-profile': {
        namespace: 'contract-ns',
        image: 'alpine:3.20',
        workspaceRoot: '/workspace',
        execStateDir: '/tmp',
      },
    },
    authorize: async (_req, op) => allowed || op === 'stop',
    lifecycleTimeoutMs: 1000,
    pollIntervalMs: 5,
    processTimeoutMs: 5000,
    maxBufferedBytes: 512,
  });

  return {
    kind: 'kubernetes',
    supportsForegroundOnlyTimeout: true,
    backend,
    request,
    revoke() {
      allowed = false;
    },
    failNextStart() {
      failStart = true;
    },
    async dispose() {
      localEnv.cleanup();
    },
  };
}

describe.each([
  'nomad',
  'docker',
  'kubernetes',
] as const)('Shared SandboxBackend contract (%s)', (kind) => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {});
    }
  });

  async function setup(): Promise<ContractHarness> {
    const root = await mkdtemp(join(tmpdir(), `hv-contract-${kind}-`));
    const workspaceDir = join(root, 'workspace');
    const stateDir = join(root, 'state');
    await Promise.all([
      mkdir(workspaceDir, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
    ]);
    const harness =
      kind === 'nomad'
        ? await createNomadHarness(workspaceDir, stateDir)
        : kind === 'docker'
          ? await createDockerHarness(workspaceDir, stateDir)
          : await createKubernetesHarness(workspaceDir, stateDir);
    cleanups.push(async () => {
      await harness.dispose();
      await rm(root, { recursive: true, force: true });
    });
    return harness;
  }

  it('enforces scoped idempotent lifecycle and prevents stopped-handle reuse', async () => {
    const { backend, request } = await setup();
    const [a, b] = await Promise.all([
      backend.start(request),
      backend.start(request),
    ]);
    expect(a).toEqual(b);
    expect(await backend.status(a)).toBe('running');
    await expect(
      backend.start({ ...request, credentialRef: 'different-cred' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await backend.stop(a);
    await backend.stop(a);
    expect(await backend.status(a)).toBe('stopped');
    await expect(backend.start(request)).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('enforces authorization, ownership, and cleanup on startup failure', async () => {
    const { backend, request, revoke, failNextStart } = await setup();
    await expect(
      backend.start({ ...request, imageRef: 'unknown-profile' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      backend.start({ ...request, workspaceRef: '{bad}' }),
    ).rejects.toMatchObject({ code: 'invalid' });

    failNextStart();
    await expect(backend.start(request)).rejects.toThrow();

    const handle = await backend.start({
      ...request,
      idempotencyKey: 'contract-attempt-2',
    });
    await expect(
      backend.exec({ ...handle, scopeId: 'foreign' }, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'denied' });

    expect(await backend.status(handle)).toBe('running');
    revoke();
    await expect(
      backend.exec(handle, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    await backend.stop(handle);
    await backend.stop(handle);
  });

  it('executes direct argv literally, preserves nonzero exit, and supports interactive non-TTY openProcess', async () => {
    const { backend, request } = await setup();
    const handle = await backend.start(request);

    const lit = await backend.exec(handle, {
      executable: 'printf',
      argv: ['%s|%s', 'a; echo pwned', '$HOME'],
    });
    expect(lit.exitCode).toBe(0);
    expect(Buffer.from(lit.stdout).toString()).toBe('a; echo pwned|$HOME');

    const fail = await backend.exec(handle, {
      executable: '/bin/sh',
      argv: ['-c', 'echo err-line >&2; exit 7'],
    });
    expect(fail.exitCode).toBe(7);
    expect(Buffer.from(fail.stderr).toString().trim()).toBe('err-line');

    const proc = await backend.openProcess(handle, {
      executable: process.execPath,
      argv: [
        '-e',
        'process.stdin.on("data", d => { process.stdout.write(d); process.stderr.write("ok"); });',
      ],
    });
    const stdout = proc.stdout[Symbol.asyncIterator]();
    const stderrChunks: Buffer[] = [];
    const stderrDone = (async () => {
      for await (const chunk of proc.stderr) {
        stderrChunks.push(Buffer.from(chunk));
      }
    })();

    await proc.writeInput(Buffer.from('turn1'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('turn1');
    await proc.writeInput(Buffer.from('turn2'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('turn2');
    await proc.closeInput();
    expect((await stdout.next()).done).toBe(true);
    await stderrDone;
    expect(Buffer.concat(stderrChunks).toString()).toBe('okok');
    expect(await proc.wait()).toMatchObject({ exitCode: 0 });

    const cancelled = await backend.openProcess(handle, {
      executable: '/bin/sh',
      argv: ['-c', 'sleep 30'],
    });
    await cancelled.cancel();
    await expect(cancelled.wait()).rejects.toMatchObject({
      code: 'cancelled',
    });

    await backend.stop(handle);
  });

  it('enforces output limits and workspace-confined readFile/writeFile/cwd', async () => {
    const { backend, request } = await setup();
    const handle = await backend.start(request);

    await backend.writeFile(
      handle,
      'sub/file.bin',
      new Uint8Array([0, 1, 2, 255]),
    );
    expect(Array.from(await backend.readFile(handle, 'sub/file.bin'))).toEqual([
      0, 1, 2, 255,
    ]);

    const cwdOut = await backend.exec(handle, {
      executable: '/bin/sh',
      argv: ['-c', 'pwd'],
      cwd: 'sub',
    });
    expect(cwdOut.exitCode).toBe(0);
    expect(Buffer.from(cwdOut.stdout).toString().trim().endsWith('/sub')).toBe(
      true,
    );

    for (const badPath of ['../secret', '/etc/passwd', 'a\\b', 'sub/../../x']) {
      await expect(backend.readFile(handle, badPath)).rejects.toBeDefined();
      await expect(
        backend.writeFile(handle, badPath, new Uint8Array([1])),
      ).rejects.toBeDefined();
    }

    await expect(
      backend.exec(handle, {
        executable: 'printf',
        argv: ['%02000d', '0'],
        maxOutputBytes: 128,
      }),
    ).rejects.toMatchObject({ code: 'output-limit' });

    if (kind !== 'nomad') {
      await backend.stop(handle);
    }
  });

  it('handles execution timeout according to backend isolation semantics', async () => {
    const { backend, request, supportsForegroundOnlyTimeout } = await setup();
    const handle = await backend.start(request);

    let bgPid = 0;
    try {
      if (supportsForegroundOnlyTimeout) {
        const bg = await backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'nohup sleep 30 >/dev/null 2>&1 & echo $!'],
        });
        bgPid = Number(Buffer.from(bg.stdout).toString().trim());
        expect(bgPid).toBeGreaterThan(0);
      }

      await expect(
        backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', 'sleep 30'],
          timeoutMs: 80,
        }),
      ).rejects.toMatchObject({ code: 'timeout' });

      if (supportsForegroundOnlyTimeout) {
        expect(await backend.status(handle)).toBe('running');
        const check = await backend.exec(handle, {
          executable: '/bin/sh',
          argv: ['-c', `kill -0 ${bgPid}`],
        });
        expect(check.exitCode).toBe(0);
      } else {
        expect(await backend.status(handle)).toBe('stopped');
      }
    } finally {
      if (bgPid > 0) {
        try {
          process.kill(bgPid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
      await backend.stop(handle);
    }
  });
});
