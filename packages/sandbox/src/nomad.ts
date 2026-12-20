import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path/posix';
import type {
  NomadSandboxOptions,
  NomadSandboxProfile,
  NomadSandboxRecord,
} from './nomad-types.js';
import { createProcess } from './process.js';
import {
  type SandboxBackend,
  type SandboxCommand,
  SandboxError,
  type SandboxHandle,
  type SandboxProcess,
  type SandboxProcessCommand,
  type SandboxStartRequest,
  type SandboxStatus,
} from './types.js';

const selector = /^[a-zA-Z0-9][a-zA-Z0-9_.:@/+~-]{0,255}$/;
const nomadName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const inputLimit = 16 * 1024 * 1024;
const hardTimeout = 24 * 60 * 60 * 1000;
const terminalStates = ['complete', 'failed', 'lost'];

type Save = (record: NomadSandboxRecord) => Promise<void>;

function invalid(): never {
  throw new SandboxError('invalid');
}
function denied(): never {
  throw new SandboxError('denied');
}
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function fingerprint(request: SandboxStartRequest) {
  return digest([
    request.scopeId,
    request.idempotencyKey,
    request.imageRef,
    request.workspaceRef,
    request.credentialRef ?? null,
  ]);
}
function integer(value: number | undefined, fallback: number, max: number) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) invalid();
  return result;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SandboxError('protocol');
  return value as Record<string, unknown>;
}
function array(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new SandboxError('protocol');
  return value.map(object);
}
function validateStart(request: SandboxStartRequest) {
  for (const value of [
    request.scopeId,
    request.idempotencyKey,
    request.imageRef,
    request.workspaceRef,
    ...(request.credentialRef === undefined ? [] : [request.credentialRef]),
  ]) {
    if (typeof value !== 'string' || !selector.test(value)) invalid();
  }
  // Keep only known keys in host custody records.
  return {
    scopeId: request.scopeId,
    idempotencyKey: request.idempotencyKey,
    imageRef: request.imageRef,
    workspaceRef: request.workspaceRef,
    ...(request.credentialRef === undefined
      ? {}
      : { credentialRef: request.credentialRef }),
  };
}
function verifyProfile(profile: NomadSandboxProfile) {
  for (const value of [
    profile.namespace,
    profile.parentJobId,
    profile.taskGroup,
    profile.task,
  ]) {
    if (typeof value !== 'string' || !nomadName.test(value)) invalid();
  }
  for (const path of [profile.workspaceRoot, profile.helperExecutable]) {
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      path === '/' ||
      resolve(path) !== path ||
      path.includes('\0')
    )
      invalid();
  }
}

function sameProfile(a: NomadSandboxProfile, b: NomadSandboxProfile) {
  return (
    a.namespace === b.namespace &&
    a.parentJobId === b.parentJobId &&
    a.taskGroup === b.taskGroup &&
    a.task === b.task &&
    a.workspaceRoot === b.workspaceRoot &&
    a.helperExecutable === b.helperExecutable
  );
}
function relativePath(root: string, path: string) {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 4096 ||
    path.includes('\\') ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
    path.split('/').includes('..')
  )
    invalid();
  const target = relative(root, resolve(root, path));
  if (target === '..' || target.startsWith('../') || isAbsolute(target))
    denied();
  return target || '.';
}
function directArgv(command: SandboxProcessCommand) {
  if (
    !command.executable ||
    typeof command.executable !== 'string' ||
    (command.argv !== undefined && !Array.isArray(command.argv))
  )
    invalid();
  const argv = [command.executable, ...(command.argv ?? [])];
  if (
    argv.some(
      (arg) =>
        typeof arg !== 'string' ||
        arg.includes('\0') ||
        Buffer.byteLength(arg) > 32 * 1024,
    ) ||
    Buffer.byteLength(JSON.stringify(argv)) > 128 * 1024
  )
    invalid();
  return argv;
}
function jobPath(id: string, suffix = '') {
  return `/v1/job/${encodeURIComponent(id)}${suffix}`;
}
function query(
  path: string,
  namespace: string,
  params: Record<string, string> = {},
) {
  return `${path}?${new URLSearchParams({ namespace, ...params })}`;
}
function jobIdMatches(id: unknown, record: NomadSandboxRecord): id is string {
  return (
    typeof id === 'string' &&
    id.startsWith(`${record.profile.parentJobId}/dispatch-`) &&
    /^[\w./-]+$/.test(id) &&
    id.length <= 512 &&
    !id.split('/').includes('..')
  );
}
function verifyJob(
  job: Record<string, unknown>,
  record: NomadSandboxRecord,
  id: string,
) {
  if (
    job.ID !== id ||
    job.Namespace !== record.profile.namespace ||
    job.ParentID !== record.profile.parentJobId ||
    job.Dispatched !== true
  )
    denied();
  const meta = object(job.Meta);
  if (
    meta.scope_id !== record.request.scopeId ||
    meta.idempotency_key !== record.request.idempotencyKey ||
    meta.request_fingerprint !== fingerprint(record.request)
  )
    denied();
}
function verifyAllocation(
  alloc: Record<string, unknown>,
  record: NomadSandboxRecord,
  id?: string,
) {
  if (
    typeof alloc.ID !== 'string' ||
    !uuid.test(alloc.ID) ||
    (id && alloc.ID !== id) ||
    alloc.Namespace !== record.profile.namespace ||
    alloc.JobID !== record.dispatchedJobId ||
    alloc.TaskGroup !== record.profile.taskGroup
  )
    denied();
}
function isRunning(alloc: Record<string, unknown>, record: NomadSandboxRecord) {
  if (alloc.ClientStatus !== 'running' || alloc.DesiredStatus !== 'run')
    return false;
  return (
    object(object(alloc.TaskStates)[record.profile.task]).State === 'running'
  );
}

/** Build a host-authorized Nomad-backed sandbox. No SDK-owned global endpoints, credentials, or deployment identifiers. */
export function createNomadSandboxBackend(
  options: NomadSandboxOptions,
): SandboxBackend {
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
  const heartbeatMs = integer(options.heartbeatIntervalMs, 10_000, hardTimeout);
  const localProcesses = new Map<string, Set<SandboxProcess>>();

  async function request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    deadline: number,
    body?: unknown,
  ) {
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
      if (response.status === 404) return undefined;
      if (response.status === 401 || response.status === 403) denied();
      if (response.status < 200 || response.status >= 300)
        throw new SandboxError('unavailable');
      return response.body;
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxError(signal.aborted ? 'timeout' : 'unavailable');
    } finally {
      clearTimeout(timer);
    }
  }

  async function authorize(
    record: NomadSandboxRecord,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ) {
    try {
      if (await options.authorize(record.request, operation)) return;
    } catch {
      /* Host denials are bounded. */
    }
    denied();
  }

  async function findJob(
    record: NomadSandboxRecord,
    deadline: number,
  ): Promise<string | undefined> {
    const list = array(
      await request(
        'GET',
        query('/v1/jobs', record.profile.namespace, {
          prefix: `${record.profile.parentJobId}/dispatch-`,
        }),
        deadline,
      ),
    );
    const matches: string[] = [];
    for (const entry of list) {
      if (
        !jobIdMatches(entry.ID, record) ||
        entry.Namespace !== record.profile.namespace
      )
        denied();
      const value = await request(
        'GET',
        query(jobPath(entry.ID), record.profile.namespace),
        deadline,
      );
      if (value === undefined) continue;
      const job = object(value);
      const meta = object(job.Meta);
      if (
        meta.scope_id === record.request.scopeId &&
        meta.idempotency_key === record.request.idempotencyKey
      ) {
        verifyJob(job, record, entry.ID);
        matches.push(entry.ID);
      }
    }
    if (matches.length > 1) throw new SandboxError('uncertain');
    return matches[0];
  }

  async function checkedJob(record: NomadSandboxRecord, deadline: number) {
    const id = record.dispatchedJobId;
    if (!jobIdMatches(id, record)) denied();
    const value = await request(
      'GET',
      query(jobPath(id), record.profile.namespace),
      deadline,
    );
    if (value === undefined) throw new SandboxError('unavailable');
    const job = object(value);
    verifyJob(job, record, id);
    return job;
  }

  async function allocations(record: NomadSandboxRecord, deadline: number) {
    const id = record.dispatchedJobId;
    if (!jobIdMatches(id, record)) denied();
    const list = array(
      await request(
        'GET',
        query(jobPath(id, '/allocations'), record.profile.namespace, {
          all: 'true',
        }),
        deadline,
      ),
    );
    for (const alloc of list) verifyAllocation(alloc, record);
    return list;
  }

  async function checkedAllocation(
    record: NomadSandboxRecord,
    deadline: number,
  ) {
    const job = await checkedJob(record, deadline);
    if (job.Stop === true) throw new SandboxError('unavailable');
    const id = record.allocationId;
    if (!id || !uuid.test(id)) denied();
    const allocation = object(
      await request(
        'GET',
        query(`/v1/allocation/${id}`, record.profile.namespace),
        deadline,
      ),
    );
    verifyAllocation(allocation, record, id);
    verifyJob(object(allocation.Job), record, record.dispatchedJobId!);
    return allocation;
  }

  async function waitPoll(deadline: number) {
    if (deadline <= Date.now()) throw new SandboxError('timeout');
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(pollMs, deadline - Date.now())),
    );
  }

  async function stopRecord(record: NomadSandboxRecord, save: Save) {
    if (record.state === 'stopped') return;
    const deadline = Date.now() + lifecycleMs;
    const id = record.dispatchedJobId;
    if (!id || !jobIdMatches(id, record)) throw new SandboxError('uncertain');
    await checkedJob(record, deadline);
    // The verified job is the deregistration target. Allocation evidence is
    // required to confirm shutdown, even after Nomad accepts the DELETE.
    record.state = 'stopping';
    await save(record);
    await request(
      'DELETE',
      query(jobPath(id), record.profile.namespace, { purge: 'false' }),
      deadline,
    );
    for (;;) {
      const job = await checkedJob(record, deadline);
      let list: Awaited<ReturnType<typeof allocations>>;
      try {
        list = await allocations(record, deadline);
      } catch (error) {
        if (
          error instanceof SandboxError &&
          (error.code === 'denied' || error.code === 'protocol')
        ) {
          throw new SandboxError('cleanup');
        }
        throw error;
      }
      if (
        job.Stop === true &&
        (!record.allocationId ||
          list.some((alloc) => alloc.ID === record.allocationId)) &&
        list.every(
          (alloc) =>
            typeof alloc.ClientStatus === 'string' &&
            terminalStates.includes(alloc.ClientStatus) &&
            alloc.ClientStatus !== 'lost',
        )
      ) {
        record.state = 'stopped';
        await save(record);
        return;
      }
      await waitPoll(deadline);
    }
  }

  async function owned<T>(
    handle: SandboxHandle,
    operation: 'exec' | 'status' | 'stop',
    action: (record: NomadSandboxRecord, save: Save) => Promise<T>,
  ): Promise<T> {
    if (
      !handle ||
      typeof handle.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(handle.id) ||
      typeof handle.scopeId !== 'string' ||
      !selector.test(handle.scopeId)
    )
      denied();
    return options.journal.withLock(handle.id, async (record, save) => {
      if (
        !record ||
        record.request.scopeId !== handle.scopeId ||
        digest([record.request.scopeId, record.request.idempotencyKey]) !==
          handle.id
      )
        denied();
      await authorize(record, operation);
      return action(record, save);
    });
  }

  async function stop(handle: SandboxHandle) {
    await owned(handle, 'stop', stopRecord);
    // Closing a local stream is only a supplement to confirmed allocation teardown.
    const active = localProcesses.get(handle.id);
    if (active) {
      for (const process of active) void process.cancel().catch(() => {});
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
    const profile = Object.hasOwn(options.profiles, safeRequest.imageRef)
      ? options.profiles[safeRequest.imageRef]
      : undefined;
    if (!profile) denied();
    verifyProfile(profile);
    const handle = {
      id: digest([safeRequest.scopeId, safeRequest.idempotencyKey]),
      scopeId: safeRequest.scopeId,
    };
    return options.journal.withLock(handle.id, async (existing, save) => {
      const record: NomadSandboxRecord = existing ?? {
        request: safeRequest,
        profile: { ...profile },
        state: 'dispatching' as const,
      };
      await authorize({ ...record, request: safeRequest }, 'start');
      if (
        fingerprint(record.request) !== fingerprint(safeRequest) ||
        !sameProfile(record.profile, profile)
      )
        denied();
      const deadline = Date.now() + timeout;
      if (record.state === 'active') {
        if (!isRunning(await checkedAllocation(record, deadline), record))
          throw new SandboxError('unavailable');
        return handle;
      }
      if (record.state !== 'dispatching') throw new SandboxError('unavailable');
      if (!existing) {
        // Durable intent is recorded before the first dispatch. Future retries reconcile, never dispatch again.
        await save(record);
        try {
          const response = object(
            await request(
              'POST',
              query(
                jobPath(profile.parentJobId, '/dispatch'),
                profile.namespace,
                { idempotency_token: handle.id },
              ),
              deadline,
              {
                Meta: {
                  scope_id: safeRequest.scopeId,
                  idempotency_key: safeRequest.idempotencyKey,
                  request_fingerprint: fingerprint(safeRequest),
                },
              },
            ),
          );
          const id = response.DispatchedJobID;
          if (!jobIdMatches(id, record)) denied();
          record.dispatchedJobId = id;
          await checkedJob(record, deadline);
          await save(record);
        } catch {
          // Read back the canonical job; response bodies and upstream errors can contain sensitive text.
          record.dispatchedJobId = undefined;
        }
      }
      if (!record.dispatchedJobId) {
        record.dispatchedJobId = await findJob(record, Date.now() + timeout);
        if (!record.dispatchedJobId) throw new SandboxError('uncertain');
        await save(record);
      }
      try {
        await checkedJob(record, deadline);
        for (;;) {
          const list = await allocations(record, deadline);
          // A job-long sandbox is never silently moved to a replacement allocation.
          if (
            list.length > 1 ||
            (list.length === 1 &&
              terminalStates.includes(String(list[0].ClientStatus)))
          )
            throw new SandboxError('unavailable');
          if (list.length === 1 && isRunning(list[0], record)) {
            record.allocationId = list[0].ID as string;
            if (!isRunning(await checkedAllocation(record, deadline), record))
              throw new SandboxError('unavailable');
            record.state = 'active';
            await save(record);
            return handle;
          }
          await waitPoll(deadline);
        }
      } catch (error) {
        try {
          await stopRecord(record, save);
        } catch {
          throw new SandboxError('cleanup');
        }
        throw error;
      }
    });
  }

  async function openWithArgv(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
    build: (profile: NomadSandboxProfile) => string[],
  ) {
    const timeoutMs = Math.min(
      integer(command.timeoutMs, processLimitMs, hardTimeout),
      processLimitMs,
    );
    const maxOutputBytes = Math.min(
      integer(command.maxOutputBytes, outputLimit, 128 * 1024 * 1024),
      outputLimit,
    );
    return owned(handle, 'exec', async (record, save) => {
      if (
        record.state !== 'active' ||
        record.processPending ||
        !isRunning(
          await checkedAllocation(record, Date.now() + lifecycleMs),
          record,
        )
      )
        throw new SandboxError('unavailable');
      const argv = build(record.profile);
      const path = query(
        `/v1/client/allocation/${record.allocationId}/exec`,
        record.profile.namespace,
        {
          task: record.profile.task,
          tty: 'false',
          command: JSON.stringify(argv),
        },
      );
      record.processPending = true;
      await save(record);
      const started = performance.now();
      const handshakeMs = Math.min(timeoutMs, lifecycleMs);
      const processDeadline = started + timeoutMs;
      let socket: Awaited<
        ReturnType<NomadSandboxOptions['transport']['openExec']>
      >;
      const handshake = new AbortController();
      let handshakeDeadline: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        handshakeDeadline = setTimeout(() => {
          handshake.abort();
          reject(new SandboxError('timeout'));
        }, handshakeMs);
      });
      const pendingSocket = Promise.resolve().then(() =>
        options.transport.openExec(path, handshake.signal),
      );
      try {
        socket = await Promise.race([pendingSocket, timeout]);
        if (performance.now() >= started + handshakeMs) handshake.abort();
        if (handshake.signal.aborted) throw new SandboxError('timeout');
      } catch {
        clearTimeout(handshakeDeadline);
        if (handshake.signal.aborted) {
          // A transport that resolves after its deadline must not leak a late socket.
          void pendingSocket.then((late) => late.close()).catch(() => {});
        }
        // An exec handshake failure can have launched a foreground process remotely.
        try {
          await stopRecord(record, save);
        } catch {
          throw new SandboxError('cleanup');
        }
        throw new SandboxError(
          handshake.signal.aborted ? 'timeout' : 'disconnected',
        );
      } finally {
        clearTimeout(handshakeDeadline);
      }
      const inner = createProcess(socket, {
        timeoutMs: Math.max(0, processDeadline - performance.now()),
        maxOutputBytes,
        maxBufferedBytes: Math.min(bufferLimit, maxOutputBytes),
        heartbeatIntervalMs: heartbeatMs,
        cleanup: () => stop(handle),
      });
      const completion = inner.wait().then(async (exit) => {
        try {
          await options.journal.withLock(handle.id, async (current, update) => {
            if (
              !current ||
              current.request.scopeId !== handle.scopeId ||
              current.allocationId !== record.allocationId
            )
              denied();
            if (current.state !== 'active') throw new SandboxError('cancelled');
            current.processPending = false;
            await update(current);
          });
        } catch {
          try {
            await stop(handle);
          } catch {
            /* Custody remains fail-closed. */
          }
          throw new SandboxError('cleanup');
        }
        return exit;
      });
      const process: SandboxProcess = { ...inner, wait: () => completion };
      const active = localProcesses.get(handle.id) ?? new Set<SandboxProcess>();
      active.add(process);
      localProcesses.set(handle.id, active);
      const retire = () => {
        active.delete(process);
        if (!active.size) localProcesses.delete(handle.id);
      };
      void process.wait().then(retire, retire);
      return process;
    });
  }

  async function openProcess(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
  ) {
    const argv = directArgv(command);
    return openWithArgv(handle, command, (profile) =>
      command.cwd === undefined
        ? argv
        : [
            profile.helperExecutable,
            'exec',
            relativePath(profile.workspaceRoot, command.cwd),
            ...argv,
          ],
    );
  }

  async function collect(process: SandboxProcess, stdin?: Uint8Array) {
    async function read(stream: AsyncIterable<Uint8Array>) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      return new Uint8Array(Buffer.concat(chunks));
    }
    try {
      const input = (async () => {
        try {
          if (stdin?.length) await process.writeInput(stdin);
          await process.closeInput();
        } catch (error) {
          // A command may legitimately exit before it finishes consuming stdin.
          await process.wait();
          if (
            !(error instanceof SandboxError) ||
            !['invalid', 'disconnected'].includes(error.code)
          )
            throw error;
        }
      })();
      const [stdout, stderr, exit] = await Promise.all([
        read(process.stdout),
        read(process.stderr),
        process.wait(),
        input,
      ]);
      return { ...exit, stdout, stderr };
    } catch (error) {
      // Await authoritative exit even when an output queue reports a limit/connection failure first.
      await process.wait();
      throw error;
    }
  }

  return {
    start,
    openProcess,
    stop,
    async exec(handle: SandboxHandle, command: SandboxCommand) {
      const stdin =
        typeof command.stdin === 'string'
          ? Buffer.from(command.stdin)
          : command.stdin;
      if (
        stdin !== undefined &&
        (!(stdin instanceof Uint8Array) || stdin.length > inputLimit)
      )
        invalid();
      return collect(await openProcess(handle, command), stdin);
    },
    async readFile(handle, path, maxBytes) {
      const result = await collect(
        await openWithArgv(
          handle,
          { executable: 'read', maxOutputBytes: maxBytes },
          (profile) => [
            profile.helperExecutable,
            'read',
            relativePath(profile.workspaceRoot, path),
          ],
        ),
      );
      if (result.exitCode !== 0) throw new SandboxError('command-failed');
      return result.stdout;
    },
    async writeFile(handle, path, bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length > inputLimit)
        invalid();
      const result = await collect(
        await openWithArgv(handle, { executable: 'write' }, (profile) => [
          profile.helperExecutable,
          'write',
          relativePath(profile.workspaceRoot, path),
        ]),
        bytes,
      );
      if (result.exitCode !== 0) throw new SandboxError('command-failed');
    },
    async status(handle): Promise<SandboxStatus> {
      return owned(handle, 'status', async (record) => {
        if (record.state === 'stopped') return 'stopped';
        if (record.state === 'dispatching') return 'starting';
        if (record.state === 'stopping') throw new SandboxError('cleanup');
        if (
          !isRunning(
            await checkedAllocation(record, Date.now() + lifecycleMs),
            record,
          )
        )
          throw new SandboxError('unavailable');
        return 'running';
      });
    },
  };
}
