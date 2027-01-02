import { spawn } from 'node:child_process';
import {
  buildExecWrapperArgv,
  buildKillExecArgv,
  buildReadFileArgv,
  buildWriteFileArgv,
  collectProcess,
  createExecId,
  createInMemorySandboxJournal,
  denied,
  digest,
  directArgv,
  fingerprint,
  frameBytes,
  handleIdPattern,
  hardTimeout,
  inputLimit,
  integer,
  invalid,
  KEEPALIVE_COMMAND,
  OutputQueue,
  ReadyGate,
  relativePath,
  selectorPattern,
  validateAbsoluteCanonicalPath,
  validateStart,
} from './shared.js';
import {
  type SandboxBackend,
  type SandboxCommand,
  SandboxError,
  type SandboxExit,
  type SandboxHandle,
  type SandboxJournal,
  type SandboxProcess,
  type SandboxProcessCommand,
  type SandboxStartRequest,
  type SandboxStatus,
} from './types.js';

const dockerNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const dockerUserPattern =
  /^(?:[1-9][0-9]*(?::[1-9][0-9]*)?|[a-z_][a-z0-9_-]{0,31}(?::[a-z_][a-z0-9_-]{0,31})?)$/;
const dockerMemoryPattern = /^[1-9][0-9]*(?:[bkmgBKMG])?$/;
const dockerCpuPattern = /^(?:0?\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)$/;
const defaultCliEnvKeys = [
  'PATH',
  'HOME',
  'TMPDIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'XDG_RUNTIME_DIR',
] as const;

export interface DockerRunResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface DockerSpawnedProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  readonly exit: Promise<number>;
  writeInput(bytes: Uint8Array): Promise<void>;
  closeInput(): Promise<void>;
  kill(signal?: NodeJS.Signals): void;
}

/** Injectable Docker CLI runner for unit tests or custom daemon invocations. */
export interface DockerRunner {
  run(
    args: readonly string[],
    options: {
      signal: AbortSignal;
      stdin?: Uint8Array;
      maxOutputBytes?: number;
    },
  ): Promise<DockerRunResult>;
  spawn(
    args: readonly string[],
    options: {
      signal: AbortSignal;
    },
  ): Promise<DockerSpawnedProcess>;
}

export interface DockerCliRunnerOptions {
  /** Docker binary name or path. Defaults to 'docker'. */
  executable?: string;
  /** Optional explicit host environment passed only to the Docker CLI process. */
  env?: Readonly<Record<string, string>>;
}

export interface DockerWorkspaceMount {
  type: 'bind' | 'volume';
  source: string;
  readOnly?: boolean;
}

export interface DockerSandboxProfile {
  image: string;
  /** Workspace root inside the container. Defaults to '/workspace'. */
  workspaceRoot?: string;
  /** Non-root user ('uid:gid' or non-root username). Defaults to '65532:65532'. */
  user?: string;
  /** Docker network mode. Defaults to 'none'. Any non-'none' value requires allowEgress: true. */
  network?: string;
  /** Explicit operator opt-in required when network is not 'none'. */
  allowEgress?: boolean;
  /** Container memory limit passed to `--memory`. Defaults to '512m'. */
  memoryLimit?: string;
  /** Container CPU limit passed to `--cpus`. Defaults to '1'. */
  cpus?: string;
  /** Container PID limit passed to `--pids-limit`. Defaults to 256. */
  pidsLimit?: number;
  /** Mount the container root filesystem read-only (`--read-only`). */
  readOnlyRootfs?: boolean;
  /** Mount an ephemeral tmpfs at workspaceRoot when resolveWorkspace is absent. Defaults to true. */
  workspaceTmpfs?: boolean;
  /** Long-lived container entrypoint command. Defaults to a signal-aware sleep loop. */
  command?: readonly string[];
  /** Optional trusted image helper executable for workspace-confined exec/read/write. */
  helperExecutable?: string;
  /** POSIX shell inside container for foreground exec isolation & file I/O. Defaults to '/bin/sh'. */
  shellExecutable?: string;
  /** Ephemeral container directory for foreground exec PID files. Defaults to '/tmp'. */
  execStateDir?: string;
}

export interface NormalizedDockerProfile {
  image: string;
  workspaceRoot: string;
  user: string;
  network: string;
  allowEgress: boolean;
  memoryLimit: string;
  cpus: string;
  pidsLimit: number;
  readOnlyRootfs: boolean;
  workspaceTmpfs: boolean;
  command: readonly string[];
  helperExecutable?: string;
  shellExecutable: string;
  execStateDir: string;
}

export interface DockerSandboxRecord {
  request: SandboxStartRequest;
  profile: NormalizedDockerProfile;
  containerName: string;
  containerId?: string;
  processPending?: boolean;
  state: 'dispatching' | 'active' | 'stopping' | 'stopped';
}

export interface DockerSandboxOptions {
  runner?: DockerRunner;
  journal?: SandboxJournal<DockerSandboxRecord>;
  profiles: Readonly<Record<string, DockerSandboxProfile>>;
  authorize(
    request: SandboxStartRequest,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ): Promise<boolean>;
  /** Optional host callback mapping an approved request to a workspace bind or volume mount. */
  resolveWorkspace?(
    request: SandboxStartRequest,
  ):
    | DockerWorkspaceMount
    | undefined
    | Promise<DockerWorkspaceMount | undefined>;
  lifecycleTimeoutMs?: number;
  pollIntervalMs?: number;
  processTimeoutMs?: number;
  maxOutputBytes?: number;
  maxBufferedBytes?: number;
}

function defaultCliEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of defaultCliEnvKeys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Default local Docker CLI runner using `node:child_process` (`shell: false`). */
export function createDockerCliRunner(
  options: DockerCliRunnerOptions = {},
): DockerRunner {
  const executable = options.executable ?? 'docker';
  if (
    typeof executable !== 'string' ||
    !executable ||
    executable.includes('\0')
  ) {
    invalid();
  }
  const baseEnv = options.env ? { ...options.env } : defaultCliEnv();

  return {
    async run(args, runOptions) {
      if (runOptions.signal.aborted) throw new SandboxError('cancelled');
      const maxBytes = runOptions.maxOutputBytes ?? 4 * 1024 * 1024;
      return new Promise<DockerRunResult>((resolveRun, rejectRun) => {
        const child = spawn(executable, [...args], {
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          env: baseEnv,
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          runOptions.signal.removeEventListener('abort', onAbort);
          fn();
        };

        const clearKillTimer = () => {
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
        };

        const terminateChild = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            /* ignore */
          }
          if (killTimer === undefined) {
            killTimer = setTimeout(() => {
              killTimer = undefined;
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }, 100);
          }
        };

        const onAbort = () => {
          terminateChild();
          finish(() => rejectRun(new SandboxError('timeout')));
        };
        runOptions.signal.addEventListener('abort', onAbort, { once: true });

        const collectChunk = (target: Buffer[], chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            terminateChild();
            finish(() => rejectRun(new SandboxError('output-limit')));
            return;
          }
          target.push(chunk);
        };

        child.stdout.on('data', (chunk: Buffer) =>
          collectChunk(stdoutChunks, chunk),
        );
        child.stderr.on('data', (chunk: Buffer) =>
          collectChunk(stderrChunks, chunk),
        );
        child.on('error', () => {
          clearKillTimer();
          finish(() => rejectRun(new SandboxError('unavailable')));
        });
        child.on('close', (code) => {
          clearKillTimer();
          finish(() =>
            resolveRun({
              exitCode: code ?? 1,
              stdout: new Uint8Array(Buffer.concat(stdoutChunks)),
              stderr: new Uint8Array(Buffer.concat(stderrChunks)),
            }),
          );
        });

        child.stdin.on('error', () => {});
        if (runOptions.stdin?.length) {
          child.stdin.end(runOptions.stdin);
        } else {
          child.stdin.end();
        }
      });
    },

    async spawn(args, spawnOptions) {
      if (spawnOptions.signal.aborted) throw new SandboxError('cancelled');
      const child = spawn(executable, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: baseEnv,
      });

      let spawnError: SandboxError | undefined;
      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      };
      spawnOptions.signal.addEventListener('abort', onAbort, { once: true });

      const exit = new Promise<number>((resolveExit, rejectExit) => {
        child.once('error', () => {
          spawnOptions.signal.removeEventListener('abort', onAbort);
          spawnError = new SandboxError('unavailable');
          rejectExit(spawnError);
        });
        child.once('close', (code, sig) => {
          spawnOptions.signal.removeEventListener('abort', onAbort);
          if (code !== null) resolveExit(code);
          else if (sig) resolveExit(128);
          else resolveExit(1);
        });
      });
      void exit.catch(() => {});

      child.stdin.on('error', () => {});

      return {
        stdout: child.stdout as AsyncIterable<Uint8Array>,
        stderr: child.stderr as AsyncIterable<Uint8Array>,
        exit,
        async writeInput(bytes) {
          if (spawnError) throw spawnError;
          if (
            child.stdin.destroyed ||
            child.stdin.writableEnded ||
            child.exitCode !== null
          ) {
            throw new SandboxError('disconnected');
          }
          await new Promise<void>((resolveWrite, rejectWrite) => {
            const onError = () => {
              cleanup();
              rejectWrite(new SandboxError('disconnected'));
            };
            const onDrain = () => {
              cleanup();
              resolveWrite();
            };
            const cleanup = () => {
              child.stdin.off('error', onError);
              child.stdin.off('drain', onDrain);
            };
            child.stdin.once('error', onError);
            const ok = child.stdin.write(bytes, (err) => {
              if (err) {
                cleanup();
                rejectWrite(new SandboxError('disconnected'));
              } else if (ok) {
                cleanup();
                resolveWrite();
              }
            });
            if (!ok) {
              child.stdin.once('drain', onDrain);
            }
          });
        },
        async closeInput() {
          if (child.stdin.destroyed || child.stdin.writableEnded) return;
          await new Promise<void>((resolveEnd) => {
            child.stdin.end(() => resolveEnd());
          });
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
}

function normalizeProfile(
  profile: DockerSandboxProfile,
): NormalizedDockerProfile {
  if (!profile || typeof profile !== 'object') invalid();
  if (
    typeof profile.image !== 'string' ||
    !profile.image ||
    profile.image.length > 512 ||
    profile.image.startsWith('-') ||
    /[\s\0]/.test(profile.image) ||
    Array.from(profile.image).some((c) => c.charCodeAt(0) < 32)
  ) {
    invalid();
  }
  const workspaceRoot = validateAbsoluteCanonicalPath(
    profile.workspaceRoot ?? '/workspace',
  );
  if (workspaceRoot.includes(',')) invalid();
  const user = profile.user ?? '65532:65532';
  if (
    typeof user !== 'string' ||
    !dockerUserPattern.test(user) ||
    user === 'root' ||
    user.startsWith('root:') ||
    user.endsWith(':root') ||
    user === '0' ||
    user.startsWith('0:') ||
    user.endsWith(':0')
  ) {
    invalid();
  }
  const readOnlyRootfs = profile.readOnlyRootfs === true;
  const workspaceTmpfs = profile.workspaceTmpfs !== false;
  const ids = parseExplicitUserIds(user);
  if ((workspaceTmpfs || readOnlyRootfs) && (!ids.uid || !ids.gid)) {
    // Explicit numeric uid:gid is required when tmpfs ownership must match container uid/gid.
    invalid();
  }
  const network = profile.network ?? 'none';
  const allowEgress = profile.allowEgress === true;
  if (typeof network !== 'string' || !dockerNamePattern.test(network)) {
    invalid();
  }
  if (network === 'host' || network.startsWith('container:')) denied();
  if (network !== 'none' && !allowEgress) denied();

  const memoryLimit = profile.memoryLimit ?? '512m';
  if (
    typeof memoryLimit !== 'string' ||
    !dockerMemoryPattern.test(memoryLimit)
  ) {
    invalid();
  }
  const cpus = profile.cpus ?? '1';
  if (
    typeof cpus !== 'string' ||
    !dockerCpuPattern.test(cpus) ||
    !(Number(cpus) > 0)
  ) {
    invalid();
  }
  const pidsLimit = integer(profile.pidsLimit, 256, 100_000);
  const shellExecutable = validateAbsoluteCanonicalPath(
    profile.shellExecutable ?? '/bin/sh',
  );
  const execStateDir = validateAbsoluteCanonicalPath(
    profile.execStateDir ?? '/tmp',
  );
  const helperExecutable =
    profile.helperExecutable === undefined
      ? undefined
      : validateAbsoluteCanonicalPath(profile.helperExecutable);
  const command = profile.command ?? KEEPALIVE_COMMAND;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== 'string' || part.includes('\0'))
  ) {
    invalid();
  }

  return {
    image: profile.image,
    workspaceRoot,
    user,
    network,
    allowEgress,
    memoryLimit,
    cpus,
    pidsLimit,
    readOnlyRootfs,
    workspaceTmpfs,
    command: [...command],
    ...(helperExecutable ? { helperExecutable } : {}),
    shellExecutable,
    execStateDir,
  };
}

function sameProfile(a: NormalizedDockerProfile, b: NormalizedDockerProfile) {
  return (
    a.image === b.image &&
    a.workspaceRoot === b.workspaceRoot &&
    a.user === b.user &&
    a.network === b.network &&
    a.allowEgress === b.allowEgress &&
    a.memoryLimit === b.memoryLimit &&
    a.cpus === b.cpus &&
    a.pidsLimit === b.pidsLimit &&
    a.readOnlyRootfs === b.readOnlyRootfs &&
    a.workspaceTmpfs === b.workspaceTmpfs &&
    a.helperExecutable === b.helperExecutable &&
    a.shellExecutable === b.shellExecutable &&
    a.execStateDir === b.execStateDir &&
    a.command.length === b.command.length &&
    a.command.every((value, idx) => value === b.command[idx])
  );
}

function validateMount(
  mount: DockerWorkspaceMount,
  workspaceRoot: string,
): DockerWorkspaceMount {
  if (!mount || typeof mount !== 'object') invalid();
  if (mount.type === 'bind') {
    const source = validateAbsoluteCanonicalPath(mount.source);
    if (
      source.includes(',') ||
      source === '/var/run/docker.sock' ||
      source === '/run/docker.sock' ||
      source.endsWith('/docker.sock')
    ) {
      denied();
    }
    if (workspaceRoot.includes(',')) invalid();
    return {
      type: 'bind',
      source,
      readOnly: mount.readOnly === true,
    };
  }
  if (mount.type === 'volume') {
    if (
      typeof mount.source !== 'string' ||
      !dockerNamePattern.test(mount.source) ||
      mount.source.includes(',')
    ) {
      invalid();
    }
    return {
      type: 'volume',
      source: mount.source,
      readOnly: mount.readOnly === true,
    };
  }
  invalid();
}

function parseExplicitUserIds(user: string): { uid?: string; gid?: string } {
  const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(user);
  if (!match) return {};
  return { uid: match[1], gid: match[2] };
}

function isMissingContainerStderr(
  stderr: Uint8Array,
  containerName: string,
): boolean {
  const text = Buffer.from(stderr).toString('utf8').toLowerCase();
  const name = containerName.toLowerCase();
  if (
    text.includes('cannot connect to the docker daemon') ||
    text.includes('is the docker daemon running') ||
    text.includes('docker.sock') ||
    text.includes('dial unix') ||
    text.includes('no such file or directory')
  ) {
    return false;
  }
  return (
    text.includes(`no such container: ${name}`) ||
    text.includes(`no such object: ${name}`) ||
    text.includes(`no such container`) ||
    text.includes(`no such object`)
  );
}

/** Build a hardened local Docker job-long SandboxBackend. */
export function createDockerSandboxBackend(
  options: DockerSandboxOptions,
): SandboxBackend {
  if (!options || typeof options.authorize !== 'function') invalid();
  const runner = options.runner ?? createDockerCliRunner();
  const journal =
    options.journal ?? createInMemorySandboxJournal<DockerSandboxRecord>();
  const lifecycleMs = integer(options.lifecycleTimeoutMs, 60_000, hardTimeout);
  const pollMs = integer(options.pollIntervalMs, 250, lifecycleMs);
  const processLimitMs = integer(
    options.processTimeoutMs,
    300_000,
    hardTimeout,
  );
  const outputLimit = integer(
    options.maxOutputBytes,
    inputLimit,
    128 * 1024 * 1024,
  );
  const bufferLimit = integer(
    options.maxBufferedBytes,
    Math.min(outputLimit, 1024 * 1024),
    outputLimit,
  );
  const activeProcesses = new Map<string, Set<SandboxProcess>>();

  async function runBounded(
    args: readonly string[],
    deadline: number,
    stdin?: Uint8Array,
    maxBytes?: number,
  ): Promise<DockerRunResult> {
    if (deadline <= Date.now()) throw new SandboxError('timeout');
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1, deadline - Date.now()),
    );
    try {
      return await runner.run(args, {
        signal: controller.signal,
        stdin,
        maxOutputBytes: maxBytes,
      });
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxError(
        controller.signal.aborted ? 'timeout' : 'unavailable',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function authorize(
    record: DockerSandboxRecord,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ) {
    try {
      if (await options.authorize(record.request, operation)) return;
    } catch {
      /* Host denials are bounded. */
    }
    denied();
  }

  function verifyContainer(
    inspected: Record<string, unknown>,
    record: DockerSandboxRecord,
    handleId: string,
  ) {
    const config =
      inspected.Config && typeof inspected.Config === 'object'
        ? (inspected.Config as Record<string, unknown>)
        : undefined;
    const labels =
      config?.Labels && typeof config.Labels === 'object'
        ? (config.Labels as Record<string, unknown>)
        : undefined;
    if (
      !labels ||
      labels['com.happyvertical.sandbox.handle'] !== handleId ||
      labels['com.happyvertical.sandbox.scope_id'] !== record.request.scopeId ||
      labels['com.happyvertical.sandbox.idempotency_key'] !==
        record.request.idempotencyKey ||
      labels['com.happyvertical.sandbox.fingerprint'] !==
        fingerprint(record.request) ||
      labels['com.happyvertical.sandbox.profile_digest'] !==
        digest(record.profile)
    ) {
      denied();
    }
    if (
      record.containerId &&
      (typeof inspected.Id !== 'string' || inspected.Id !== record.containerId)
    ) {
      denied();
    }
  }

  async function inspectContainer(
    record: DockerSandboxRecord,
    handleId: string,
    deadline: number,
  ): Promise<Record<string, unknown> | undefined> {
    const result = await runBounded(
      ['inspect', record.containerName],
      deadline,
    );
    if (result.exitCode !== 0) {
      if (isMissingContainerStderr(result.stderr, record.containerName)) {
        return undefined;
      }
      throw new SandboxError('unavailable');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(result.stdout).toString('utf8'));
    } catch {
      throw new SandboxError('protocol');
    }
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new SandboxError('protocol');
    }
    const inspected = entry as Record<string, unknown>;
    verifyContainer(inspected, record, handleId);
    return inspected;
  }

  function isContainerRunning(inspected: Record<string, unknown>): boolean {
    const state =
      inspected.State && typeof inspected.State === 'object'
        ? (inspected.State as Record<string, unknown>)
        : undefined;
    return state?.Running === true && state?.Dead !== true;
  }

  function isContainerTerminal(inspected: Record<string, unknown>): boolean {
    const state =
      inspected.State && typeof inspected.State === 'object'
        ? (inspected.State as Record<string, unknown>)
        : undefined;
    const status = typeof state?.Status === 'string' ? state.Status : '';
    return status === 'exited' || status === 'dead' || state?.Dead === true;
  }

  async function removeContainer(
    record: DockerSandboxRecord,
    handleId: string,
    deadline: number,
  ) {
    const existing = await inspectContainer(record, handleId, deadline);
    if (!existing) return;
    const rm = await runBounded(['rm', '-f', record.containerName], deadline);
    if (
      rm.exitCode !== 0 &&
      !isMissingContainerStderr(rm.stderr, record.containerName)
    ) {
      throw new SandboxError('cleanup');
    }
    const after = await inspectContainer(record, handleId, deadline);
    if (after) throw new SandboxError('cleanup');
  }

  async function stopRecord(
    record: DockerSandboxRecord,
    handleId: string,
    save: (next: DockerSandboxRecord) => Promise<void>,
  ) {
    if (record.state === 'stopped') return;
    const deadline = Date.now() + lifecycleMs;
    record.state = 'stopping';
    await save(record);
    try {
      await removeContainer(record, handleId, deadline);
    } catch (error) {
      if (error instanceof SandboxError && error.code === 'denied') throw error;
      throw new SandboxError(
        error instanceof SandboxError && error.code === 'timeout'
          ? 'timeout'
          : 'cleanup',
      );
    }
    record.processPending = false;
    record.state = 'stopped';
    await save(record);
  }

  async function owned<T>(
    handle: SandboxHandle,
    operation: 'exec' | 'status' | 'stop',
    action: (
      record: DockerSandboxRecord,
      save: (next: DockerSandboxRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    if (
      !handle ||
      typeof handle.id !== 'string' ||
      !handleIdPattern.test(handle.id) ||
      typeof handle.scopeId !== 'string' ||
      !selectorPattern.test(handle.scopeId)
    ) {
      denied();
    }
    return journal.withLock(handle.id, async (record, save) => {
      if (
        !record ||
        record.request.scopeId !== handle.scopeId ||
        digest([record.request.scopeId, record.request.idempotencyKey]) !==
          handle.id
      ) {
        denied();
      }
      await authorize(record, operation);
      return action(record, save);
    });
  }

  async function killForegroundExec(
    record: DockerSandboxRecord,
    execId: string,
  ): Promise<void> {
    const killArgv = buildKillExecArgv({
      shellExecutable: record.profile.shellExecutable,
      execId,
    });
    const deadline = Date.now() + lifecycleMs;
    const result = await runBounded(
      ['exec', record.containerName, ...killArgv],
      deadline,
    );
    if (
      result.exitCode !== 0 &&
      !isMissingContainerStderr(result.stderr, record.containerName)
    ) {
      throw new SandboxError('cleanup');
    }
  }

  async function waitPoll(deadline: number) {
    if (deadline <= Date.now()) throw new SandboxError('timeout');
    await new Promise<void>((resolveWait) =>
      setTimeout(resolveWait, Math.min(pollMs, deadline - Date.now())),
    );
  }

  async function start(
    startRequest: SandboxStartRequest,
  ): Promise<SandboxHandle> {
    const safeRequest = validateStart(startRequest);
    const timeout = Math.min(
      integer(startRequest.timeoutMs, lifecycleMs, hardTimeout),
      lifecycleMs,
    );
    const rawProfile = Object.hasOwn(options.profiles, safeRequest.imageRef)
      ? options.profiles[safeRequest.imageRef]
      : undefined;
    if (!rawProfile) denied();
    const profile = normalizeProfile(rawProfile);
    const handle: SandboxHandle = {
      id: digest([safeRequest.scopeId, safeRequest.idempotencyKey]),
      scopeId: safeRequest.scopeId,
    };
    const containerName = `hv-sbx-${handle.id.slice(0, 24)}`;

    return journal.withLock(handle.id, async (existing, save) => {
      const record: DockerSandboxRecord = existing ?? {
        request: safeRequest,
        profile,
        containerName,
        state: 'dispatching',
      };
      await authorize({ ...record, request: safeRequest }, 'start');
      if (
        fingerprint(record.request) !== fingerprint(safeRequest) ||
        !sameProfile(record.profile, profile)
      ) {
        denied();
      }
      const deadline = Date.now() + timeout;
      if (record.state === 'active') {
        const inspected = await inspectContainer(record, handle.id, deadline);
        if (!inspected || !isContainerRunning(inspected)) {
          throw new SandboxError('unavailable');
        }
        return handle;
      }
      if (record.state !== 'dispatching') {
        throw new SandboxError('unavailable');
      }
      if (!existing) {
        await save(record);
      }

      const existingContainer = await inspectContainer(
        record,
        handle.id,
        deadline,
      );
      if (!existingContainer) {
        let mount: DockerWorkspaceMount | undefined;
        if (options.resolveWorkspace) {
          const resolved = await options.resolveWorkspace(safeRequest);
          if (resolved !== undefined) {
            mount = validateMount(resolved, profile.workspaceRoot);
          }
        }
        const ids = parseExplicitUserIds(profile.user);
        const tmpfsOwnership =
          ids.uid && ids.gid ? `,uid=${ids.uid},gid=${ids.gid}` : '';
        const runArgs: string[] = [
          'run',
          '-d',
          '--name',
          containerName,
          '--init',
          '--network',
          profile.network,
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--user',
          profile.user,
          '--memory',
          profile.memoryLimit,
          '--cpus',
          profile.cpus,
          '--pids-limit',
          String(profile.pidsLimit),
          '--workdir',
          profile.workspaceRoot,
          '--label',
          `com.happyvertical.sandbox.handle=${handle.id}`,
          '--label',
          `com.happyvertical.sandbox.scope_id=${safeRequest.scopeId}`,
          '--label',
          `com.happyvertical.sandbox.idempotency_key=${safeRequest.idempotencyKey}`,
          '--label',
          `com.happyvertical.sandbox.fingerprint=${fingerprint(safeRequest)}`,
          '--label',
          `com.happyvertical.sandbox.profile_digest=${digest(profile)}`,
        ];
        if (profile.readOnlyRootfs) {
          runArgs.push(
            '--read-only',
            '--tmpfs',
            `${profile.execStateDir}:rw,noexec,nosuid,nodev,size=64m${tmpfsOwnership}`,
          );
        }
        if (mount) {
          const ro = mount.readOnly ? ',readonly' : '';
          runArgs.push(
            '--mount',
            `type=${mount.type},src=${mount.source},dst=${profile.workspaceRoot}${ro}`,
          );
        } else if (profile.workspaceTmpfs) {
          runArgs.push(
            '--tmpfs',
            `${profile.workspaceRoot}:rw,nosuid,nodev${tmpfsOwnership},mode=0700`,
          );
        }
        runArgs.push(profile.image, ...profile.command);

        try {
          const runResult = await runBounded(runArgs, deadline);
          if (runResult.exitCode !== 0) {
            const conflicted = await inspectContainer(
              record,
              handle.id,
              deadline,
            );
            if (!conflicted) {
              throw new SandboxError('unavailable');
            }
          }
        } catch (error) {
          await stopRecord(record, handle.id, save).catch(() => {
            throw new SandboxError('cleanup');
          });
          throw error;
        }
      }

      try {
        for (;;) {
          const inspected = await inspectContainer(record, handle.id, deadline);
          if (!inspected || isContainerTerminal(inspected)) {
            throw new SandboxError('unavailable');
          }
          if (isContainerRunning(inspected)) {
            if (typeof inspected.Id !== 'string' || inspected.Id.length === 0) {
              throw new SandboxError('protocol');
            }
            record.containerId = inspected.Id;
            record.state = 'active';
            await save(record);
            return handle;
          }
          await waitPoll(deadline);
        }
      } catch (error) {
        await stopRecord(record, handle.id, save).catch(() => {
          throw new SandboxError('cleanup');
        });
        throw error;
      }
    });
  }

  async function openDockerProcess(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
    buildArgs: (
      record: DockerSandboxRecord,
      execId: string,
    ) => { execArgs: string[]; trackForeground: boolean },
  ): Promise<SandboxProcess> {
    const timeoutMs = Math.min(
      integer(command.timeoutMs, processLimitMs, hardTimeout),
      processLimitMs,
    );
    const maxOutputBytes = Math.min(
      integer(command.maxOutputBytes, outputLimit, 128 * 1024 * 1024),
      outputLimit,
    );
    const maxBufferedBytes = Math.min(bufferLimit, maxOutputBytes);

    return owned(handle, 'exec', async (record, save) => {
      if (record.state !== 'active' || record.processPending) {
        throw new SandboxError('unavailable');
      }
      const inspected = await inspectContainer(
        record,
        handle.id,
        Date.now() + lifecycleMs,
      );
      if (!inspected || !isContainerRunning(inspected)) {
        throw new SandboxError('unavailable');
      }

      const execId = createExecId();
      const { execArgs, trackForeground } = buildArgs(record, execId);
      record.processPending = true;
      await save(record);

      const started = Date.now();
      const spawnController = new AbortController();
      let spawned: DockerSpawnedProcess;
      try {
        const deadline = Date.now() + Math.min(timeoutMs, lifecycleMs);
        const timer = setTimeout(
          () => spawnController.abort(),
          Math.max(1, deadline - Date.now()),
        );
        try {
          spawned = await runner.spawn(
            ['exec', '-i', record.containerName, ...execArgs],
            { signal: spawnController.signal },
          );
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        if (trackForeground) {
          await killForegroundExec(record, execId);
        }
        try {
          record.processPending = false;
          await save(record);
        } catch {
          throw new SandboxError('cleanup');
        }
        throw error instanceof SandboxError
          ? error
          : new SandboxError(
              spawnController.signal.aborted ? 'timeout' : 'unavailable',
            );
      }

      const stdout = new OutputQueue(maxBufferedBytes);
      const stderr = new OutputQueue(maxBufferedBytes);
      const readyGate = trackForeground ? new ReadyGate(execId) : undefined;
      let totalBytes = 0;
      let settled = false;
      let writing = false;
      let inputClosed = false;
      let cleanupPromise: Promise<void> | undefined;
      let resolveExit!: (exit: SandboxExit) => void;
      let rejectExit!: (error: SandboxError) => void;
      const exitPromise = new Promise<SandboxExit>((res, rej) => {
        resolveExit = res;
        rejectExit = rej;
      });
      void exitPromise.catch(() => {});

      const releaseForegroundLock = async () => {
        await journal.withLock(handle.id, async (current, update) => {
          if (!current || current.request.scopeId !== handle.scopeId) denied();
          if (current.state === 'active') {
            current.processPending = false;
            await update(current);
          }
        });
      };

      const fail = (reason: SandboxError): Promise<void> => {
        if (cleanupPromise) return cleanupPromise;
        if (settled) return Promise.resolve();
        settled = true;
        clearTimeout(deadlineTimer);
        readyGate?.fail(reason);
        stdout.end(reason);
        stderr.end(reason);
        cleanupPromise = (async () => {
          try {
            if (trackForeground) {
              await killForegroundExec(record, execId);
            }
          } finally {
            spawned.kill('SIGKILL');
          }
          await releaseForegroundLock();
        })().then(
          () => {
            rejectExit(reason);
          },
          (err) => {
            const mapped =
              err instanceof SandboxError ? err : new SandboxError('cleanup');
            rejectExit(mapped);
            throw mapped;
          },
        );
        void cleanupPromise.catch(() => {});
        return cleanupPromise;
      };

      const deadlineTimer = setTimeout(() => {
        void fail(new SandboxError('timeout'));
      }, timeoutMs);

      const emitChunk = (queue: OutputQueue, bytes: Uint8Array) => {
        totalBytes += bytes.byteLength;
        if (totalBytes > maxOutputBytes) {
          throw new SandboxError('output-limit');
        }
        queue.push(bytes);
      };

      const pump = async (
        source: AsyncIterable<Uint8Array>,
        queue: OutputQueue,
        gate?: ReadyGate,
      ) => {
        for await (const chunk of source) {
          if (settled) return;
          const bytes =
            chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          if (gate) {
            gate.push(bytes, (filtered) => emitChunk(queue, filtered));
          } else {
            emitChunk(queue, bytes);
          }
        }
        if (gate) {
          gate.flush((filtered) => emitChunk(queue, filtered));
        }
        queue.end();
      };

      void (async () => {
        try {
          const [, , code] = await Promise.all([
            pump(spawned.stdout, stdout),
            pump(spawned.stderr, stderr, readyGate),
            spawned.exit,
          ]);
          if (settled) return;
          try {
            await releaseForegroundLock();
          } catch {
            if (!settled) {
              settled = true;
              clearTimeout(deadlineTimer);
              const err = new SandboxError('cleanup');
              readyGate?.fail(err);
              stdout.end(err);
              stderr.end(err);
              rejectExit(err);
            }
            return;
          }
          if (settled) return;
          settled = true;
          clearTimeout(deadlineTimer);
          resolveExit({
            exitCode: code,
            durationMs: Date.now() - started,
          });
        } catch (error) {
          await fail(
            error instanceof SandboxError
              ? error
              : new SandboxError('disconnected'),
          );
        }
      })().catch(() => {});

      const proc: SandboxProcess = {
        stdout,
        stderr,
        async writeInput(bytes) {
          if (
            !(bytes instanceof Uint8Array) ||
            bytes.length > inputLimit ||
            inputClosed ||
            writing ||
            settled
          ) {
            throw new SandboxError('invalid');
          }
          writing = true;
          try {
            for (let offset = 0; offset < bytes.length; offset += frameBytes) {
              if (settled) throw new SandboxError('disconnected');
              await spawned.writeInput(
                bytes.subarray(offset, offset + frameBytes),
              );
            }
          } catch (error) {
            if (error instanceof SandboxError && error.code === 'invalid') {
              throw error;
            }
            await fail(new SandboxError('disconnected'));
            throw new SandboxError('disconnected');
          } finally {
            writing = false;
          }
        },
        async closeInput() {
          if (inputClosed || settled) return;
          if (writing) throw new SandboxError('invalid');
          writing = true;
          inputClosed = true;
          try {
            await spawned.closeInput();
          } catch {
            await fail(new SandboxError('disconnected'));
            throw new SandboxError('disconnected');
          } finally {
            writing = false;
          }
        },
        wait: () => exitPromise,
        cancel: () => fail(new SandboxError('cancelled')),
      };

      const active =
        activeProcesses.get(handle.id) ?? new Set<SandboxProcess>();
      active.add(proc);
      activeProcesses.set(handle.id, active);
      const retire = () => {
        active.delete(proc);
        if (!active.size) activeProcesses.delete(handle.id);
      };
      void proc.wait().then(retire, retire);

      if (readyGate) {
        await readyGate.promise;
      }

      return proc;
    });
  }

  async function openProcess(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
  ): Promise<SandboxProcess> {
    const argv = directArgv(command);
    return openDockerProcess(handle, command, (record, execId) => {
      const cwdRel =
        command.cwd === undefined
          ? '.'
          : relativePath(record.profile.workspaceRoot, command.cwd);
      if (record.profile.helperExecutable) {
        const helperArgv =
          command.cwd === undefined
            ? argv
            : [record.profile.helperExecutable, 'exec', cwdRel, ...argv];
        return {
          execArgs: buildExecWrapperArgv({
            shellExecutable: record.profile.shellExecutable,
            execId,
            workspaceRoot: record.profile.workspaceRoot,
            cwdRelative: '.',
            argv: helperArgv,
          }),
          trackForeground: true,
        };
      }
      return {
        execArgs: buildExecWrapperArgv({
          shellExecutable: record.profile.shellExecutable,
          execId,
          workspaceRoot: record.profile.workspaceRoot,
          cwdRelative: cwdRel,
          argv,
        }),
        trackForeground: true,
      };
    });
  }

  return {
    start,
    openProcess,
    async exec(handle, command: SandboxCommand) {
      const stdin =
        typeof command.stdin === 'string'
          ? Buffer.from(command.stdin)
          : command.stdin;
      if (
        stdin !== undefined &&
        (!(stdin instanceof Uint8Array) || stdin.length > inputLimit)
      ) {
        invalid();
      }
      return collectProcess(await openProcess(handle, command), stdin);
    },
    async readFile(handle, path, maxBytes) {
      const effectiveMax = Math.min(
        integer(maxBytes, outputLimit, 128 * 1024 * 1024),
        outputLimit,
      );
      const proc = await openDockerProcess(
        handle,
        { executable: 'read', maxOutputBytes: effectiveMax },
        (record) => {
          const rel = relativePath(record.profile.workspaceRoot, path);
          if (record.profile.helperExecutable) {
            return {
              execArgs: [record.profile.helperExecutable, 'read', rel],
              trackForeground: false,
            };
          }
          return {
            execArgs: buildReadFileArgv({
              shellExecutable: record.profile.shellExecutable,
              workspaceRoot: record.profile.workspaceRoot,
              relPath: rel,
              maxBytes: effectiveMax,
            }),
            trackForeground: false,
          };
        },
      );
      const result = await collectProcess(proc);
      if (result.exitCode === 13) denied();
      if (result.exitCode === 14) throw new SandboxError('output-limit');
      if (result.exitCode === 15) throw new SandboxError('unavailable');
      if (result.exitCode !== 0) throw new SandboxError('command-failed');
      return result.stdout;
    },
    async writeFile(handle, path, bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length > inputLimit) {
        invalid();
      }
      const proc = await openDockerProcess(
        handle,
        { executable: 'write' },
        (record, execId) => {
          const rel = relativePath(record.profile.workspaceRoot, path);
          if (record.profile.helperExecutable) {
            return {
              execArgs: [record.profile.helperExecutable, 'write', rel],
              trackForeground: false,
            };
          }
          return {
            execArgs: buildWriteFileArgv({
              shellExecutable: record.profile.shellExecutable,
              workspaceRoot: record.profile.workspaceRoot,
              relPath: rel,
              execId,
            }),
            trackForeground: false,
          };
        },
      );
      const result = await collectProcess(proc, bytes);
      if (result.exitCode === 13) denied();
      if (result.exitCode === 15) throw new SandboxError('unavailable');
      if (result.exitCode !== 0) throw new SandboxError('command-failed');
    },
    async status(handle): Promise<SandboxStatus> {
      return owned(handle, 'status', async (record) => {
        if (record.state === 'stopped') return 'stopped';
        if (record.state === 'dispatching') return 'starting';
        if (record.state === 'stopping') throw new SandboxError('cleanup');
        const inspected = await inspectContainer(
          record,
          handle.id,
          Date.now() + lifecycleMs,
        );
        if (!inspected || !isContainerRunning(inspected)) {
          throw new SandboxError('unavailable');
        }
        return 'running';
      });
    },
    async stop(handle) {
      await owned(handle, 'stop', (record, save) =>
        stopRecord(record, handle.id, save),
      );
      const active = activeProcesses.get(handle.id);
      if (active) {
        for (const proc of active) {
          void proc.cancel().catch(() => {});
        }
      }
    },
  };
}
