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
  object,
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

const k8sNamePattern = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const k8sCpuPattern = /^(?:[1-9][0-9]*m|[0-9]+(?:\.[0-9]+)?)$/;
const k8sMemoryPattern = /^[1-9][0-9]*(?:Ki|Mi|Gi|Ti|Pi|Ei|K|M|G|T|P|E)?$/;

/** Non-TTY binary channel WebSocket (`v5.channel.k8s.io` / `v4.channel.k8s.io`). */
export interface KubernetesExecSocket {
  readonly messages: AsyncIterable<Uint8Array>;
  send(frame: Uint8Array): Promise<void>;
  close(): void;
  readonly protocol: string;
}

/** Authenticated Kubernetes API server HTTP/exec transport supplied by the host. */
export interface KubernetesTransport {
  request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }>;
  openExec(path: string, signal: AbortSignal): Promise<KubernetesExecSocket>;
}

export interface KubernetesSandboxProfile {
  namespace: string;
  image: string;
  containerName?: string;
  workspaceRoot?: string;
  /** Non-root UID (> 0). Defaults to 65532. */
  runAsUser?: number;
  /** Non-root GID (> 0). Defaults to 65532. */
  runAsGroup?: number;
  /** Pod fsGroup (> 0). Defaults to 65532. */
  fsGroup?: number;
  cpuLimit?: string;
  memoryLimit?: string;
  cpuRequest?: string;
  memoryRequest?: string;
  ephemeralStorageLimit?: string;
  readOnlyRootFilesystem?: boolean;
  /** Optional Kubernetes Pod `activeDeadlineSeconds` cap. */
  activeDeadlineSeconds?: number;
  /** Mount an `emptyDir` at workspaceRoot. Defaults to true. */
  workspaceEmptyDir?: boolean;
  command?: readonly string[];
  helperExecutable?: string;
  shellExecutable?: string;
  execStateDir?: string;
  /** Bounded diagnostic log fetch cap on failed Pod start (bytes). Defaults to 65536. */
  maxLogBytes?: number;
}

export interface NormalizedKubernetesProfile {
  namespace: string;
  image: string;
  containerName: string;
  workspaceRoot: string;
  runAsUser: number;
  runAsGroup: number;
  fsGroup: number;
  cpuLimit: string;
  memoryLimit: string;
  cpuRequest: string;
  memoryRequest: string;
  ephemeralStorageLimit?: string;
  readOnlyRootFilesystem: boolean;
  activeDeadlineSeconds?: number;
  workspaceEmptyDir: boolean;
  command: readonly string[];
  helperExecutable?: string;
  shellExecutable: string;
  execStateDir: string;
  maxLogBytes: number;
}

export interface KubernetesSandboxRecord {
  request: SandboxStartRequest;
  profile: NormalizedKubernetesProfile;
  podName: string;
  podUid?: string;
  processPending?: boolean;
  state: 'dispatching' | 'active' | 'stopping' | 'stopped';
}

export interface KubernetesSandboxOptions {
  transport: KubernetesTransport;
  journal?: SandboxJournal<KubernetesSandboxRecord>;
  profiles: Readonly<Record<string, KubernetesSandboxProfile>>;
  authorize(
    request: SandboxStartRequest,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ): Promise<boolean>;
  lifecycleTimeoutMs?: number;
  pollIntervalMs?: number;
  processTimeoutMs?: number;
  maxOutputBytes?: number;
  maxBufferedBytes?: number;
}

function validateK8sName(value: string): string {
  if (typeof value !== 'string' || !k8sNamePattern.test(value)) invalid();
  return value;
}

function validateResource(
  value: string | undefined,
  fallback: string,
  pattern: RegExp,
): string {
  const actual = value ?? fallback;
  if (typeof actual !== 'string' || !pattern.test(actual)) invalid();
  return actual;
}

function normalizeProfile(
  profile: KubernetesSandboxProfile,
): NormalizedKubernetesProfile {
  if (!profile || typeof profile !== 'object') invalid();
  const namespace = validateK8sName(profile.namespace);
  const containerName = validateK8sName(profile.containerName ?? 'sandbox');
  if (
    typeof profile.image !== 'string' ||
    !profile.image ||
    profile.image.length > 512 ||
    /[\s\0]/.test(profile.image) ||
    Array.from(profile.image).some((c) => c.charCodeAt(0) < 32)
  ) {
    invalid();
  }
  const workspaceRoot = validateAbsoluteCanonicalPath(
    profile.workspaceRoot ?? '/workspace',
  );
  const runAsUser = integer(profile.runAsUser, 65532, 2_147_483_647);
  const runAsGroup = integer(profile.runAsGroup, 65532, 2_147_483_647);
  const fsGroup = integer(profile.fsGroup, 65532, 2_147_483_647);
  const cpuLimit = validateResource(profile.cpuLimit, '1', k8sCpuPattern);
  if (!(Number(cpuLimit.replace(/m$/, '')) > 0)) invalid();
  const memoryLimit = validateResource(
    profile.memoryLimit,
    '512Mi',
    k8sMemoryPattern,
  );
  const cpuRequest = validateResource(
    profile.cpuRequest,
    '100m',
    k8sCpuPattern,
  );
  if (!(Number(cpuRequest.replace(/m$/, '')) > 0)) invalid();
  const memoryRequest = validateResource(
    profile.memoryRequest,
    '128Mi',
    k8sMemoryPattern,
  );
  const ephemeralStorageLimit =
    profile.ephemeralStorageLimit === undefined
      ? undefined
      : validateResource(
          profile.ephemeralStorageLimit,
          '1Gi',
          k8sMemoryPattern,
        );
  const activeDeadlineSeconds =
    profile.activeDeadlineSeconds === undefined
      ? undefined
      : integer(profile.activeDeadlineSeconds, 3600, 86_400);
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
  const maxLogBytes = integer(profile.maxLogBytes, 64 * 1024, 1024 * 1024);
  const command = profile.command ?? KEEPALIVE_COMMAND;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== 'string' || part.includes('\0'))
  ) {
    invalid();
  }

  return {
    namespace,
    image: profile.image,
    containerName,
    workspaceRoot,
    runAsUser,
    runAsGroup,
    fsGroup,
    cpuLimit,
    memoryLimit,
    cpuRequest,
    memoryRequest,
    ...(ephemeralStorageLimit ? { ephemeralStorageLimit } : {}),
    readOnlyRootFilesystem: profile.readOnlyRootFilesystem === true,
    ...(activeDeadlineSeconds !== undefined ? { activeDeadlineSeconds } : {}),
    workspaceEmptyDir: profile.workspaceEmptyDir !== false,
    command: [...command],
    ...(helperExecutable ? { helperExecutable } : {}),
    shellExecutable,
    execStateDir,
    maxLogBytes,
  };
}

function sameProfile(
  a: NormalizedKubernetesProfile,
  b: NormalizedKubernetesProfile,
) {
  return (
    a.namespace === b.namespace &&
    a.image === b.image &&
    a.containerName === b.containerName &&
    a.workspaceRoot === b.workspaceRoot &&
    a.runAsUser === b.runAsUser &&
    a.runAsGroup === b.runAsGroup &&
    a.fsGroup === b.fsGroup &&
    a.cpuLimit === b.cpuLimit &&
    a.memoryLimit === b.memoryLimit &&
    a.cpuRequest === b.cpuRequest &&
    a.memoryRequest === b.memoryRequest &&
    a.ephemeralStorageLimit === b.ephemeralStorageLimit &&
    a.readOnlyRootFilesystem === b.readOnlyRootFilesystem &&
    a.activeDeadlineSeconds === b.activeDeadlineSeconds &&
    a.workspaceEmptyDir === b.workspaceEmptyDir &&
    a.helperExecutable === b.helperExecutable &&
    a.shellExecutable === b.shellExecutable &&
    a.execStateDir === b.execStateDir &&
    a.maxLogBytes === b.maxLogBytes &&
    a.command.length === b.command.length &&
    a.command.every((value, idx) => value === b.command[idx])
  );
}

function podPath(namespace: string, podName?: string, suffix = ''): string {
  const base = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`;
  return podName ? `${base}/${encodeURIComponent(podName)}${suffix}` : base;
}

function buildExecPath(
  record: KubernetesSandboxRecord,
  argv: readonly string[],
): string {
  const params = new URLSearchParams();
  params.set('container', record.profile.containerName);
  params.set('stdin', 'true');
  params.set('stdout', 'true');
  params.set('stderr', 'true');
  params.set('tty', 'false');
  for (const arg of argv) {
    params.append('command', arg);
  }
  return `${podPath(record.profile.namespace, record.podName, '/exec')}?${params.toString()}`;
}

function buildPodManifest(
  handleId: string,
  record: KubernetesSandboxRecord,
): Record<string, unknown> {
  const { profile, request } = record;
  const volumeMounts: Record<string, unknown>[] = [];
  const volumes: Record<string, unknown>[] = [];

  if (profile.workspaceEmptyDir) {
    volumes.push({ name: 'workspace', emptyDir: {} });
    volumeMounts.push({ name: 'workspace', mountPath: profile.workspaceRoot });
  }
  if (profile.readOnlyRootFilesystem) {
    volumes.push({
      name: 'exec-state',
      emptyDir: { sizeLimit: '64Mi' },
    });
    volumeMounts.push({
      name: 'exec-state',
      mountPath: profile.execStateDir,
    });
  }

  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: record.podName,
      namespace: profile.namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'happyvertical-sandbox',
        'happyvertical.com/sandbox-id': handleId.slice(0, 32),
      },
      annotations: {
        'happyvertical.com/handle-id': handleId,
        'happyvertical.com/scope-id': request.scopeId,
        'happyvertical.com/idempotency-key': request.idempotencyKey,
        'happyvertical.com/request-fingerprint': fingerprint(request),
        'happyvertical.com/profile-digest': digest(profile),
      },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      ...(profile.activeDeadlineSeconds !== undefined
        ? { activeDeadlineSeconds: profile.activeDeadlineSeconds }
        : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: profile.runAsUser,
        runAsGroup: profile.runAsGroup,
        fsGroup: profile.fsGroup,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: profile.containerName,
          image: profile.image,
          command: [...profile.command],
          workingDir: profile.workspaceRoot,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: profile.runAsUser,
            runAsGroup: profile.runAsGroup,
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: profile.readOnlyRootFilesystem,
            capabilities: {
              drop: ['ALL'],
            },
          },
          resources: {
            limits: {
              cpu: profile.cpuLimit,
              memory: profile.memoryLimit,
              ...(profile.ephemeralStorageLimit
                ? { 'ephemeral-storage': profile.ephemeralStorageLimit }
                : {}),
            },
            requests: {
              cpu: profile.cpuRequest,
              memory: profile.memoryRequest,
            },
          },
          ...(volumeMounts.length ? { volumeMounts } : {}),
        },
      ],
      ...(volumes.length ? { volumes } : {}),
    },
  };
}

function parseK8sStatusExitCode(payload: Uint8Array): number {
  let parsed: Record<string, unknown>;
  try {
    parsed = object(JSON.parse(Buffer.from(payload).toString('utf8')));
  } catch {
    throw new SandboxError('protocol');
  }
  if (parsed.status === 'Success') return 0;
  if (parsed.status === 'Failure' && parsed.reason === 'NonZeroExitCode') {
    const details = object(parsed.details);
    const causes = details.causes;
    if (!Array.isArray(causes)) throw new SandboxError('protocol');
    for (const rawCause of causes) {
      const cause = object(rawCause);
      if (cause.reason === 'ExitCode' && typeof cause.message === 'string') {
        const code = Number(cause.message);
        if (Number.isSafeInteger(code) && code >= 0 && code <= 255) {
          return code;
        }
      }
    }
  }
  throw new SandboxError('protocol');
}

/** Build a hardened Kubernetes Pod job-long SandboxBackend. */
export function createKubernetesSandboxBackend(
  options: KubernetesSandboxOptions,
): SandboxBackend {
  if (!options?.transport || typeof options.authorize !== 'function') {
    invalid();
  }
  const journal =
    options.journal ?? createInMemorySandboxJournal<KubernetesSandboxRecord>();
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

  async function request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    deadline: number,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    if (deadline <= Date.now()) throw new SandboxError('timeout');
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          controller.abort();
          reject(new SandboxError('timeout'));
        },
        Math.max(1, deadline - Date.now()),
      );
    });
    try {
      const response = await Promise.race([
        options.transport.request(method, path, signal, body),
        timeout,
      ]);
      if (signal.aborted) throw new SandboxError('timeout');
      if (response.status === 401 || response.status === 403) denied();
      return response;
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxError(signal.aborted ? 'timeout' : 'unavailable');
    } finally {
      clearTimeout(timer);
    }
  }

  async function authorize(
    record: KubernetesSandboxRecord,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ) {
    try {
      if (await options.authorize(record.request, operation)) return;
    } catch {
      /* Host denials are bounded. */
    }
    denied();
  }

  function verifyPod(
    pod: Record<string, unknown>,
    record: KubernetesSandboxRecord,
    handleId: string,
  ) {
    const metadata = object(pod.metadata);
    const annotations = object(metadata.annotations);
    if (
      metadata.name !== record.podName ||
      metadata.namespace !== record.profile.namespace ||
      annotations['happyvertical.com/handle-id'] !== handleId ||
      annotations['happyvertical.com/scope-id'] !== record.request.scopeId ||
      annotations['happyvertical.com/idempotency-key'] !==
        record.request.idempotencyKey ||
      annotations['happyvertical.com/request-fingerprint'] !==
        fingerprint(record.request) ||
      annotations['happyvertical.com/profile-digest'] !== digest(record.profile)
    ) {
      denied();
    }
    if (
      record.podUid &&
      (typeof metadata.uid !== 'string' || metadata.uid !== record.podUid)
    ) {
      denied();
    }
  }

  async function readPod(
    record: KubernetesSandboxRecord,
    handleId: string,
    deadline: number,
  ): Promise<Record<string, unknown> | undefined> {
    const response = await request(
      'GET',
      podPath(record.profile.namespace, record.podName),
      deadline,
    );
    if (response.status === 404) return undefined;
    if (response.status < 200 || response.status >= 300) {
      throw new SandboxError('unavailable');
    }
    const pod = object(response.body);
    verifyPod(pod, record, handleId);
    return pod;
  }

  function isPodRunning(
    pod: Record<string, unknown>,
    record: KubernetesSandboxRecord,
  ): boolean {
    const metadata = object(pod.metadata);
    if (metadata.deletionTimestamp !== undefined) return false;
    const status = object(pod.status);
    if (status.phase !== 'Running') return false;
    if (!Array.isArray(status.containerStatuses)) return false;
    const match = status.containerStatuses.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      return (
        (entry as Record<string, unknown>).name === record.profile.containerName
      );
    });
    if (!match || typeof match !== 'object') return false;
    const state = (match as Record<string, unknown>).state;
    if (!state || typeof state !== 'object') return false;
    const stateObj = state as Record<string, unknown>;
    return stateObj.running !== undefined && stateObj.terminated === undefined;
  }

  function isPodTerminal(pod: Record<string, unknown>): boolean {
    const status =
      pod.status && typeof pod.status === 'object'
        ? (pod.status as Record<string, unknown>)
        : undefined;
    return status?.phase === 'Failed' || status?.phase === 'Succeeded';
  }

  async function waitPoll(deadline: number) {
    if (deadline <= Date.now()) throw new SandboxError('timeout');
    await new Promise<void>((resolveWait) =>
      setTimeout(resolveWait, Math.min(pollMs, deadline - Date.now())),
    );
  }

  async function stopRecord(
    record: KubernetesSandboxRecord,
    handleId: string,
    save: (next: KubernetesSandboxRecord) => Promise<void>,
  ) {
    if (record.state === 'stopped') return;
    const deadline = Date.now() + lifecycleMs;
    record.state = 'stopping';
    await save(record);

    const existing = await readPod(record, handleId, deadline);
    if (existing) {
      const del = await request(
        'DELETE',
        `${podPath(record.profile.namespace, record.podName)}?gracePeriodSeconds=0`,
        deadline,
      );
      if (del.status !== 404 && (del.status < 200 || del.status >= 300)) {
        throw new SandboxError('cleanup');
      }
      for (;;) {
        const after = await readPod(record, handleId, deadline);
        if (!after) break;
        await waitPoll(deadline);
      }
    }

    record.processPending = false;
    record.state = 'stopped';
    await save(record);
  }

  async function owned<T>(
    handle: SandboxHandle,
    operation: 'exec' | 'status' | 'stop',
    action: (
      record: KubernetesSandboxRecord,
      save: (next: KubernetesSandboxRecord) => Promise<void>,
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

  async function openSocketBounded(
    path: string,
    timeoutMs: number,
  ): Promise<KubernetesExecSocket> {
    const handshake = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        handshake.abort();
        reject(new SandboxError('timeout'));
      }, timeoutMs);
    });
    const pendingSocket = Promise.resolve().then(() =>
      options.transport.openExec(path, handshake.signal),
    );
    try {
      const socket = await Promise.race([pendingSocket, timeout]);
      if (handshake.signal.aborted) {
        socket.close();
        throw new SandboxError('timeout');
      }
      return socket;
    } catch (error) {
      clearTimeout(timer);
      if (handshake.signal.aborted) {
        void pendingSocket.then((late) => late.close()).catch(() => {});
        throw new SandboxError('timeout');
      }
      if (error instanceof SandboxError) throw error;
      throw new SandboxError('disconnected');
    } finally {
      clearTimeout(timer);
    }
  }

  async function runOneShotExec(
    record: KubernetesSandboxRecord,
    argv: readonly string[],
    timeoutMs: number,
  ): Promise<number> {
    const socket = await openSocketBounded(
      buildExecPath(record, argv),
      timeoutMs,
    );
    try {
      const deadline = Date.now() + timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SandboxError('timeout')),
          Math.max(1, deadline - Date.now()),
        );
      });
      const readStatus = (async () => {
        for await (const frame of socket.messages) {
          if (!(frame instanceof Uint8Array) || frame.byteLength === 0) {
            throw new SandboxError('protocol');
          }
          if (frame[0] === 3) {
            return parseK8sStatusExitCode(frame.subarray(1));
          }
        }
        throw new SandboxError('disconnected');
      })();
      try {
        return await Promise.race([readStatus, timeout]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      socket.close();
    }
  }

  async function killForegroundExec(
    record: KubernetesSandboxRecord,
    execId: string,
  ): Promise<void> {
    const killArgv = buildKillExecArgv({
      shellExecutable: record.profile.shellExecutable,
      execId,
    });
    const code = await runOneShotExec(record, killArgv, lifecycleMs).catch(
      () => {
        throw new SandboxError('cleanup');
      },
    );
    if (code !== 0) {
      throw new SandboxError('cleanup');
    }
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
    const podName = `hv-sbx-${handle.id.slice(0, 24)}`;

    return journal.withLock(handle.id, async (existing, save) => {
      const record: KubernetesSandboxRecord = existing ?? {
        request: safeRequest,
        profile,
        podName,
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
        const pod = await readPod(record, handle.id, deadline);
        if (!pod || !isPodRunning(pod, record)) {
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

      const existingPod = await readPod(record, handle.id, deadline);
      if (!existingPod) {
        try {
          const created = await request(
            'POST',
            podPath(profile.namespace),
            deadline,
            buildPodManifest(handle.id, record),
          );
          if (
            created.status !== 409 &&
            (created.status < 200 || created.status >= 300)
          ) {
            throw new SandboxError('unavailable');
          }
          if (created.status >= 200 && created.status < 300 && created.body) {
            verifyPod(object(created.body), record, handle.id);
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
          const pod = await readPod(record, handle.id, deadline);
          if (!pod) throw new SandboxError('unavailable');
          if (isPodTerminal(pod)) {
            // Best-effort bounded diagnostic log read without exposing raw logs.
            await request(
              'GET',
              `${podPath(profile.namespace, record.podName, '/log')}?container=${encodeURIComponent(profile.containerName)}&tailLines=50&limitBytes=${profile.maxLogBytes}`,
              deadline,
            ).catch(() => undefined);
            throw new SandboxError('unavailable');
          }
          if (isPodRunning(pod, record)) {
            const metadata = object(pod.metadata);
            if (typeof metadata.uid !== 'string' || metadata.uid.length === 0) {
              throw new SandboxError('protocol');
            }
            record.podUid = metadata.uid;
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

  async function openK8sProcess(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
    buildArgs: (
      record: KubernetesSandboxRecord,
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
      const pod = await readPod(record, handle.id, Date.now() + lifecycleMs);
      if (!pod || !isPodRunning(pod, record)) {
        throw new SandboxError('unavailable');
      }

      const execId = createExecId();
      const { execArgs, trackForeground } = buildArgs(record, execId);
      record.processPending = true;
      await save(record);

      const started = performance.now();
      const handshakeMs = Math.min(timeoutMs, lifecycleMs);
      const processDeadline = started + timeoutMs;
      let socket: KubernetesExecSocket;
      try {
        socket = await openSocketBounded(
          buildExecPath(record, execArgs),
          handshakeMs,
        );
        if (socket.protocol !== 'v5.channel.k8s.io') {
          socket.close();
          throw new SandboxError('protocol');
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
        throw error;
      }

      const stdout = new OutputQueue(maxBufferedBytes);
      const stderr = new OutputQueue(maxBufferedBytes);
      const readyGate = trackForeground ? new ReadyGate(execId) : undefined;
      let settled = false;
      let writing = false;
      let inputClosed = false;
      let totalBytes = 0;
      let cleanupPromise: Promise<void> | undefined;
      let rejectPendingSend: ((error: SandboxError) => void) | undefined;
      let resolveExit!: (exit: SandboxExit) => void;
      let rejectExit!: (error: SandboxError) => void;
      const exitPromise = new Promise<SandboxExit>((res, rej) => {
        resolveExit = res;
        rejectExit = rej;
      });
      void exitPromise.catch(() => {});

      const closeSocket = () => {
        clearTimeout(deadlineTimer);
        rejectPendingSend?.(new SandboxError('disconnected'));
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      };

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
        closeSocket();
        readyGate?.fail(reason);
        stdout.end(reason);
        stderr.end(reason);
        cleanupPromise = (async () => {
          if (trackForeground) {
            await killForegroundExec(record, execId);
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

      const remainingMs = Math.max(0, processDeadline - performance.now());
      const deadlineTimer = setTimeout(() => {
        void fail(new SandboxError('timeout'));
      }, remainingMs);

      async function sendFrame(frame: Uint8Array) {
        if (settled) throw new SandboxError('disconnected');
        try {
          await new Promise<void>((resolveSend, rejectSend) => {
            rejectPendingSend = rejectSend;
            socket.send(frame).then(resolveSend, rejectSend);
          });
        } catch {
          await fail(new SandboxError('disconnected'));
          throw new SandboxError('disconnected');
        } finally {
          rejectPendingSend = undefined;
        }
      }

      const emitStreamChunk = (queue: OutputQueue, payload: Uint8Array) => {
        totalBytes += payload.byteLength;
        if (totalBytes > maxOutputBytes) {
          throw new SandboxError('output-limit');
        }
        queue.push(payload);
      };

      void (async () => {
        try {
          for await (const frame of socket.messages) {
            if (settled) return;
            if (!(frame instanceof Uint8Array) || frame.byteLength === 0) {
              throw new SandboxError('protocol');
            }
            const channel = frame[0];
            const payload = frame.subarray(1);
            if (channel === 1) {
              emitStreamChunk(stdout, payload);
            } else if (channel === 2) {
              if (readyGate) {
                readyGate.push(payload, (filtered) =>
                  emitStreamChunk(stderr, filtered),
                );
              } else {
                emitStreamChunk(stderr, payload);
              }
            } else if (channel === 3) {
              if (readyGate) {
                readyGate.flush((filtered) =>
                  emitStreamChunk(stderr, filtered),
                );
              }
              const exitCode = parseK8sStatusExitCode(payload);
              try {
                await releaseForegroundLock();
              } catch {
                if (!settled) {
                  settled = true;
                  closeSocket();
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
              stdout.end();
              stderr.end();
              closeSocket();
              resolveExit({
                exitCode,
                durationMs: Math.round(performance.now() - started),
              });
              return;
            } else {
              throw new SandboxError('protocol');
            }
          }
          await fail(new SandboxError('disconnected'));
        } catch (error) {
          await fail(
            error instanceof SandboxError
              ? error
              : new SandboxError('protocol'),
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
              const chunk = bytes.subarray(offset, offset + frameBytes);
              const frame = new Uint8Array(chunk.byteLength + 1);
              frame[0] = 0;
              frame.set(chunk, 1);
              await sendFrame(frame);
            }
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
            await sendFrame(new Uint8Array([255, 0]));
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
    return openK8sProcess(handle, command, (record, execId) => {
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
      const proc = await openK8sProcess(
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
      const proc = await openK8sProcess(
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
        const pod = await readPod(record, handle.id, Date.now() + lifecycleMs);
        if (!pod || !isPodRunning(pod, record)) {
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
