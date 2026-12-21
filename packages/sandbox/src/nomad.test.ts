import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  createNomadSandboxBackend,
  type NomadExecSocket,
  type NomadSandboxJournal,
  type NomadSandboxOptions,
  type NomadSandboxRecord,
  type NomadTransport,
} from './index.js';
import { createProcess } from './process.js';

const namespace = 'sandbox-test';
const parent = 'approved-image';
const jobId = `${parent}/dispatch-123`;
const allocationId = '12345678-1234-1234-1234-123456789abc';
const request = {
  scopeId: 'scope-1',
  idempotencyKey: 'attempt-1',
  imageRef: 'image-ref',
  workspaceRef: 'workspace-ref',
  credentialRef: 'credential-ref',
};
const profile = {
  namespace,
  parentJobId: parent,
  taskGroup: 'worker',
  task: 'worker',
  workspaceRoot: '/workspace',
  helperExecutable: '/usr/bin/test-helper',
};

class Journal implements NomadSandboxJournal {
  records = new Map<string, NomadSandboxRecord>();
  private locks = new Map<string, Promise<unknown>>();
  withLock<T>(
    id: string,
    action: (
      record: NomadSandboxRecord | undefined,
      save: (record: NomadSandboxRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const queue = this.locks.get(id) ?? Promise.resolve();
    const result = queue
      .catch(() => {})
      .then(() =>
        action(structuredClone(this.records.get(id)), async (record) => {
          this.records.set(id, structuredClone(record));
        }),
      );
    this.locks.set(id, result);
    return result;
  }
}

class Frames implements NomadExecSocket {
  sent: Record<string, unknown>[] = [];
  private queue: string[] = [];
  private closed = false;
  private notify?: () => void;
  onSend?: (frame: Record<string, unknown>) => Promise<void> | void;
  onClose?: () => void;
  messages = this.receive();

  send(frame: string) {
    const value = JSON.parse(frame);
    this.sent.push(value);
    return Promise.resolve(this.onSend?.(value));
  }
  emit(frame: object) {
    this.queue.push(JSON.stringify(frame));
    this.notify?.();
  }
  raw(frame: string) {
    this.queue.push(frame);
    this.notify?.();
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.notify?.();
      this.onClose?.();
    }
  }
  async *receive() {
    for (;;) {
      const item = this.queue.shift();
      if (item) yield item;
      else if (this.closed) return;
      else
        await new Promise<void>((resolve) => {
          this.notify = resolve;
        });
    }
  }
}

class Nomad implements NomadTransport {
  job?: Record<string, unknown>;
  calls: { method: string; path: string; body?: unknown }[] = [];
  socket = new Frames();
  dispatches = 0;
  stops = 0;
  loseDispatchResponse = false;
  noDispatch = false;
  noAllocation = false;
  denyStop = false;
  unavailable = false;
  stallAllocationRead = false;
  lostAllocation = false;
  alterAlloc?: Record<string, unknown>;
  child?: ChildProcessWithoutNullStreams;
  processCommand?: string[];
  handshakeSignal?: AbortSignal;
  handshakeDelay?: () => Promise<void>;
  onOpen?: (socket: Frames) => void;
  allocation() {
    return {
      ID: allocationId,
      Namespace: namespace,
      JobID: jobId,
      Job: this.job,
      TaskGroup: profile.taskGroup,
      DesiredStatus: this.job?.Stop ? 'stop' : 'run',
      ClientStatus: this.lostAllocation
        ? 'lost'
        : this.job?.Stop
          ? 'complete'
          : 'running',
      TaskStates: { worker: { State: this.job?.Stop ? 'dead' : 'running' } },
      ...this.alterAlloc,
    };
  }
  async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    _signal: AbortSignal,
    body?: unknown,
  ) {
    this.calls.push({ method, path, body });
    const url = new URL(path, 'https://fixture.invalid');
    expect(url.searchParams.get('namespace')).toBe(namespace);
    const pathname = decodeURIComponent(url.pathname);
    if (method === 'POST' && pathname === `/v1/job/${parent}/dispatch`) {
      this.dispatches++;
      expect(url.searchParams.get('idempotency_token')).toMatch(
        /^[a-f0-9]{64}$/,
      );
      if (!this.noDispatch)
        this.job = {
          ID: jobId,
          Namespace: namespace,
          ParentID: parent,
          Dispatched: true,
          Stop: false,
          Meta: (body as { Meta: object }).Meta,
        };
      if (this.loseDispatchResponse || this.noDispatch)
        throw new Error('upstream private response');
      return { status: 200, body: { DispatchedJobID: jobId } };
    }
    if (method === 'GET' && pathname === '/v1/jobs')
      return {
        status: 200,
        body: this.job ? [{ ID: jobId, Namespace: namespace }] : [],
      };
    if (method === 'GET' && pathname === `/v1/job/${jobId}`)
      return { status: this.job ? 200 : 404, body: this.job };
    if (method === 'GET' && pathname === `/v1/job/${jobId}/allocations`)
      return {
        status: 200,
        body: this.noAllocation ? [] : [this.allocation()],
      };
    if (
      method === 'GET' &&
      pathname === `/v1/allocation/${allocationId}` &&
      this.stallAllocationRead
    )
      return new Promise<never>(() => {});
    if (method === 'GET' && pathname === `/v1/allocation/${allocationId}`)
      return { status: this.unavailable ? 404 : 200, body: this.allocation() };
    if (method === 'DELETE' && pathname === `/v1/job/${jobId}`) {
      this.stops++;
      expect(url.searchParams.get('purge')).toBe('false');
      if (this.denyStop)
        return { status: 403, body: 'provider private response' };
      this.job!.Stop = true;
      this.child?.kill();
      return { status: 200, body: {} };
    }
    throw Error(`unexpected fixture request ${method} ${pathname}`);
  }
  async openExec(path: string, _signal: AbortSignal) {
    this.handshakeSignal = _signal;
    const url = new URL(path, 'https://fixture.invalid');
    expect(url.pathname).toBe(`/v1/client/allocation/${allocationId}/exec`);
    expect(url.searchParams.get('namespace')).toBe(namespace);
    expect(url.searchParams.get('task')).toBe('worker');
    expect(url.searchParams.get('tty')).toBe('false');
    this.processCommand = JSON.parse(url.searchParams.get('command')!);
    this.socket = new Frames();
    this.onOpen?.(this.socket);
    await this.handshakeDelay?.();
    return this.socket;
  }
  realChild(socket: Frames) {
    // Long-lived fixture replies before stdin EOF and emits independent stderr data.
    const child = spawn(process.execPath, [
      '-e',
      'process.stdin.on("data", data => { process.stdout.write(data); process.stderr.write("ack"); });',
    ]);
    this.child = child;
    child.stdout.on('data', (bytes) =>
      socket.emit({ stdout: { data: bytes.toString('base64') } }),
    );
    child.stderr.on('data', (bytes) =>
      socket.emit({ stderr: { data: bytes.toString('base64') } }),
    );
    child.stdout.on('end', () => socket.emit({ stdout: { close: true } }));
    child.stderr.on('end', () => socket.emit({ stderr: { close: true } }));
    child.on('close', (code) => {
      if (code !== null)
        socket.emit({ exited: true, result: { exit_code: code } });
      socket.close();
    });
    socket.onSend = async (frame) => {
      const stdin = frame.stdin as
        | { data?: string; close?: boolean }
        | undefined;
      if (stdin?.data)
        await new Promise<void>((resolve, reject) =>
          child.stdin.write(Buffer.from(stdin.data!, 'base64'), (error) =>
            error ? reject(error) : resolve(),
          ),
        );
      if (stdin?.close) child.stdin.end();
    };
    socket.onClose = () => {
      if (child.exitCode === null) child.kill();
    };
  }
}

function setup(options: Partial<NomadSandboxOptions> = {}) {
  const nomad = new Nomad();
  const journal = new Journal();
  let allowed = true;
  const backendOptions: NomadSandboxOptions = {
    transport: nomad,
    journal,
    profiles: { [request.imageRef]: profile },
    authorize: async (_request, op) => allowed || op === 'stop',
    pollIntervalMs: 5,
    lifecycleTimeoutMs: 150,
    processTimeoutMs: 5000,
    heartbeatIntervalMs: 10,
    ...options,
  };
  return {
    nomad,
    journal,
    backend: createNomadSandboxBackend(backendOptions),
    recreate: () => createNomadSandboxBackend(backendOptions),
    revoke: () => {
      allowed = false;
    },
  };
}

async function drain(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function success(socket: Frames, bytes = 'okay', code = 0) {
  socket.onSend = (frame) => {
    if ((frame.stdin as { close?: boolean })?.close) {
      socket.emit({ stdout: { data: Buffer.from(bytes).toString('base64') } });
      socket.emit({ stdout: { close: true } });
      socket.emit({ stderr: { close: true } });
      socket.emit({ exited: true, result: { exit_code: code } });
    }
  };
}

describe('Nomad sandbox backend', () => {
  it('dispatches reference fingerprints only and serializes concurrent duplicate starts across adapters', async () => {
    const { backend, recreate, nomad, journal } = setup();
    const [a, b] = await Promise.all([
      backend.start(request),
      recreate().start(request),
    ]);
    expect(a).toEqual(b);
    expect(nomad.dispatches).toBe(1);
    expect(nomad.calls.find((call) => call.method === 'POST')?.body).toEqual({
      Meta: {
        scope_id: request.scopeId,
        idempotency_key: request.idempotencyKey,
        request_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(journal.records.get(a.id)?.allocationId).toBe(allocationId);
    expect(await backend.status(a)).toBe('running');
    await expect(
      backend.start({ ...request, credentialRef: 'another' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await backend.stop(a);
    await backend.stop(a);
    expect(nomad.stops).toBe(1);
    expect(await backend.status(a)).toBe('stopped');
    await expect(backend.start(request)).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('reconciles lost dispatch response; an unknown outcome never redispatches', async () => {
    const first = setup();
    first.nomad.loseDispatchResponse = true;
    await first.backend.start(request);
    expect(first.nomad.dispatches).toBe(1);
    const second = setup();
    second.nomad.noDispatch = true;
    await expect(second.backend.start(request)).rejects.toMatchObject({
      code: 'uncertain',
    });
    await expect(second.recreate().start(request)).rejects.toMatchObject({
      code: 'uncertain',
    });
    expect(second.nomad.dispatches).toBe(1);
  });

  it('denies unowned operations and deregisters only a verified job despite anomalous allocation readback', async () => {
    const { backend, nomad, revoke } = setup();
    await expect(
      backend.start({ ...request, workspaceRef: '{inline bytes}' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      backend.start({ ...request, imageRef: 'unknown' }),
    ).rejects.toMatchObject({ code: 'denied' });
    const handle = await backend.start(request);
    await expect(
      backend.stop({ ...handle, scopeId: 'foreign' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      backend.openProcess(
        { ...handle, id: 'a'.repeat(64) },
        { executable: 'echo' },
      ),
    ).rejects.toMatchObject({ code: 'denied' });
    nomad.alterAlloc = { TaskGroup: 'foreign' };
    await expect(
      backend.exec(handle, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    revoke();
    await expect(
      backend.exec(handle, { executable: 'echo' }),
    ).rejects.toMatchObject({ code: 'denied' });
    expect(nomad.processCommand).toBeUndefined();
    const job = nomad.job;
    if (!job) throw new Error('missing fixture job');
    const meta = job.Meta;
    job.Meta = { scope_id: 'foreign' };
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'denied',
    });
    expect(nomad.stops).toBe(0);
    job.Meta = meta;
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'cleanup',
    });
    expect(nomad.stops).toBe(1);
    nomad.alterAlloc = {};
    await backend.stop(handle);
  });

  it('reuses a dispatched sandbox after its durable profile keys are reordered', async () => {
    const { backend, nomad, journal, recreate } = setup();
    const handle = await backend.start(request);
    const record = journal.records.get(handle.id);
    if (!record) throw new Error('missing fixture record');
    record.profile = {
      helperExecutable: record.profile.helperExecutable,
      workspaceRoot: record.profile.workspaceRoot,
      task: record.profile.task,
      taskGroup: record.profile.taskGroup,
      parentJobId: record.profile.parentJobId,
      namespace: record.profile.namespace,
    };
    await expect(recreate().start(request)).resolves.toEqual(handle);
    record.profile.task = 'other-task';
    await expect(recreate().start(request)).rejects.toMatchObject({
      code: 'denied',
    });
    expect(nomad.dispatches).toBe(1);
  });

  it('executes direct argv, reads/writes binary files with approved helper and denies escapes', async () => {
    const { backend, nomad } = setup();
    const h = await backend.start(request);
    nomad.onOpen = (socket) => success(socket);
    const argv = ['hello world', '; touch bad', '$HOME'];
    const result = await backend.exec(h, {
      executable: 'echo',
      argv,
      stdin: 'literal',
    });
    expect(nomad.processCommand).toEqual(['echo', ...argv]);
    expect(Buffer.from(result.stdout).toString()).toBe('okay');
    expect(nomad.socket.sent[0]).toEqual({ stdin: { data: 'bGl0ZXJhbA==' } });
    await backend.exec(h, { executable: 'echo', argv, cwd: 'src' });
    expect(nomad.processCommand).toEqual([
      profile.helperExecutable,
      'exec',
      'src',
      'echo',
      ...argv,
    ]);
    expect(
      Buffer.from(await backend.readFile(h, '/workspace/out.txt')).toString(),
    ).toBe('okay');
    expect(nomad.processCommand).toEqual([
      profile.helperExecutable,
      'read',
      'out.txt',
    ]);
    await backend.writeFile(h, 'file.txt', new Uint8Array([0, 255]));
    expect(nomad.processCommand).toEqual([
      profile.helperExecutable,
      'write',
      'file.txt',
    ]);
    expect(nomad.socket.sent[0]).toEqual({ stdin: { data: 'AP8=' } });
    for (const path of [
      '../private',
      '/etc/passwd',
      'src/../../escape',
      'a\\b',
    ])
      await expect(backend.readFile(h, path)).rejects.toBeDefined();
    expect(await backend.status(h)).toBe('running');
    await backend.stop(h);
  });

  it('keeps stdin open across output turns with a real child and separate ordered binary streams', async () => {
    const { backend, nomad } = setup({ processTimeoutMs: 5000 });
    const handle = await backend.start(request);
    nomad.onOpen = (socket) => nomad.realChild(socket);
    const proc = await backend.openProcess(handle, { executable: 'fixture' });
    const stdout = proc.stdout[Symbol.asyncIterator]();
    const stderr = drain(proc.stderr);
    await proc.writeInput(Buffer.from('first'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('first');
    await proc.writeInput(Buffer.from('second'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('second');
    await proc.closeInput();
    expect((await stdout.next()).done).toBe(true);
    expect((await stderr).toString()).toBe('ackack');
    expect(await proc.wait()).toMatchObject({ exitCode: 0 });
    expect(await backend.status(handle)).toBe('running');
    await backend.stop(handle);
  });

  it('keeps a healthy exec open beyond its handshake deadline', async () => {
    const { backend, nomad } = setup({ lifecycleTimeoutMs: 35 });
    const handle = await backend.start(request);
    const proc = await backend.openProcess(handle, { executable: 'fixture' });
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(nomad.handshakeSignal?.aborted).toBe(false);
    expect(nomad.socket.sent).toContainEqual({});
    nomad.socket.emit({ exited: true, result: { exit_code: 0 } });
    expect(await proc.wait()).toMatchObject({ exitCode: 0 });
    await backend.stop(handle);
  });

  it('times out and stops a late or never-returning exec handshake', async () => {
    for (const late of [true, false]) {
      const { backend, nomad } = setup({ lifecycleTimeoutMs: 35 });
      const handle = await backend.start(request);
      let release!: () => void;
      let closed = false;
      nomad.onOpen = (socket) => {
        socket.onClose = () => {
          closed = true;
        };
      };
      nomad.handshakeDelay = () =>
        new Promise<void>((resolve) => {
          if (late) release = resolve;
        });
      await expect(
        backend.openProcess(handle, { executable: 'fixture' }),
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(nomad.handshakeSignal?.aborted).toBe(true);
      expect(await backend.status(handle)).toBe('stopped');
      if (late) {
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(closed).toBe(true);
      }
    }
  });

  it.each([
    'openProcess',
    'exec',
    'readFile',
    'writeFile',
  ] as const)('shares the host process limit across handshake and %s', async (operation) => {
    vi.useFakeTimers();
    try {
      const { backend, nomad } = setup({ processTimeoutMs: 100 });
      const handle = await backend.start(request);
      nomad.handshakeDelay = () =>
        new Promise<void>((resolve) => setTimeout(resolve, 60));
      const command = { executable: 'fixture', timeoutMs: 1000 };
      const result =
        operation === 'openProcess'
          ? backend.openProcess(handle, command).then((proc) => proc.wait())
          : operation === 'exec'
            ? backend.exec(handle, command)
            : operation === 'readFile'
              ? backend.readFile(handle, 'fixture')
              : backend.writeFile(handle, 'fixture', new Uint8Array(1));
      const outcome = vi.fn();
      const completed = result.then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(99);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(outcome).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'timeout' }),
      );
      await completed;
      expect(await backend.status(handle)).toBe('stopped');
    } finally {
      vi.useRealTimers();
    }
  });

  it('durably blocks a second foreground process while a previous session may still be alive', async () => {
    const { backend, nomad, recreate, journal } = setup();
    const handle = await backend.start(request);
    const first = await backend.openProcess(handle, { executable: 'fixture' });
    expect(journal.records.get(handle.id)?.processPending).toBe(true);
    await expect(
      recreate().openProcess(handle, { executable: 'another' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    nomad.socket.emit({ exited: true, result: {} });
    await expect(first.wait()).resolves.toMatchObject({ exitCode: 0 });
    expect(journal.records.get(handle.id)?.processPending).toBe(false);
    expect(nomad.stops).toBe(0);
    const second = await recreate().openProcess(handle, {
      executable: 'another',
    });
    await second.cancel();
    expect(await backend.status(handle)).toBe('stopped');
  });

  it.each([
    '{"exited":true}',
    '{"exited":true,"result":null}',
    '{"exited":true,"result":[]}',
    '{"exited":true,"result":{"exit_code":null}}',
    '{"exited":true,"result":{"exit_code":"0"}}',
    '{"exited":true,"result":{"exit_code":256}}',
  ])('rejects malformed terminal frame %s', async (frame) => {
    const { backend, nomad } = setup();
    const handle = await backend.start(request);
    const proc = await backend.openProcess(handle, { executable: 'fixture' });
    nomad.socket.raw(frame);
    await expect(proc.wait()).rejects.toMatchObject({ code: 'protocol' });
    expect(await backend.status(handle)).toBe('stopped');
  });

  it('distinguishes independent stream EOF, nonzero exit, heartbeat and abrupt disconnect', async () => {
    const { backend, nomad } = setup();
    const h = await backend.start(request);
    const proc = await backend.openProcess(h, { executable: 'fixture' });
    const stdout = drain(proc.stdout);
    const stderr = drain(proc.stderr);
    nomad.socket.emit({ stdout: { data: 'YQ==' } });
    nomad.socket.emit({ stdout: { close: true } });
    expect((await stdout).toString()).toBe('a');
    nomad.socket.emit({});
    nomad.socket.emit({ stderr: { data: 'Yg==' } });
    nomad.socket.emit({ stderr: { close: true } });
    nomad.socket.emit({ exited: true, result: { exit_code: 7 } });
    expect((await stderr).toString()).toBe('b');
    expect(await proc.wait()).toMatchObject({ exitCode: 7 });
    const next = await backend.openProcess(h, { executable: 'fixture' });
    nomad.socket.close();
    await expect(next.wait()).rejects.toMatchObject({ code: 'disconnected' });
    expect(await backend.status(h)).toBe('stopped');
  });

  it('rejects malformed frames and caps total output and unconsumed queue bytes', async () => {
    for (const mode of ['malformed', 'total', 'queue']) {
      const { backend, nomad } = setup({
        maxOutputBytes: 8,
        maxBufferedBytes: 4,
      });
      const h = await backend.start(request);
      const proc = await backend.openProcess(h, { executable: 'fixture' });
      if (mode === 'malformed')
        nomad.socket.raw('{"stdout":{"data":"not-base64!"}}');
      else if (mode === 'total') {
        const reading = drain(proc.stdout).catch(() => {});
        for (let i = 0; i < 3; i++) {
          nomad.socket.emit({ stdout: { data: 'MTIzNA==' } });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await reading;
      } else nomad.socket.emit({ stdout: { data: 'MTIzNDU=' } });
      await expect(proc.wait()).rejects.toMatchObject({
        code: mode === 'malformed' ? 'protocol' : 'output-limit',
      });
      expect(nomad.stops).toBe(1);
      expect(await backend.status(h)).toBe('stopped');
    }
  });

  it('serializes bounded input chunks and waits for transport backpressure', async () => {
    const { backend, nomad } = setup();
    const h = await backend.start(request);
    const proc = await backend.openProcess(h, { executable: 'fixture' });
    let release!: () => void;
    nomad.socket.onSend = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const sending = proc.writeInput(new Uint8Array(20 * 1024));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(nomad.socket.sent).toHaveLength(1);
    await expect(proc.writeInput(new Uint8Array(1))).rejects.toMatchObject({
      code: 'invalid',
    });
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(nomad.socket.sent).toHaveLength(2);
    release();
    await sending;
    await proc.cancel();
    await expect(proc.wait()).rejects.toMatchObject({ code: 'cancelled' });
    expect(await backend.status(h)).toBe('stopped');
  });

  it('releases completed send subscriptions and interrupts a pending send on cancel', async () => {
    const socket = new Frames();
    const cleanup = vi.fn(async () => {});
    const proc = createProcess(socket, {
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
      maxBufferedBytes: 1024,
      heartbeatIntervalMs: 10_000,
      cleanup,
    });
    const exit = proc.wait();
    const subscribe = vi.spyOn(exit, 'then');
    try {
      const data = new Uint8Array(1);
      for (let index = 0; index < 100; index++) {
        await proc.writeInput(data);
      }
      expect(subscribe).not.toHaveBeenCalled();
      const sendStarted = Promise.withResolvers<void>();
      const pendingSend = Promise.withResolvers<void>();
      socket.onSend = () => {
        sendStarted.resolve();
        return pendingSend.promise;
      };
      const write = proc.writeInput(data);
      await sendStarted.promise;
      expect(socket.sent).toHaveLength(101);
      const rejected = expect(write).rejects.toMatchObject({
        code: 'disconnected',
      });
      await proc.cancel();
      await rejected;
      pendingSend.resolve();
      await expect(exit).rejects.toMatchObject({ code: 'cancelled' });
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      subscribe.mockRestore();
      await proc.cancel();
    }
  });

  it('tears down after deadline and reports unconfirmed cleanup without reusing an allocation', async () => {
    const first = setup();
    const h = await first.backend.start(request);
    const proc = await first.backend.openProcess(h, {
      executable: 'stall',
      timeoutMs: 30,
    });
    await expect(proc.wait()).rejects.toMatchObject({ code: 'timeout' });
    expect(await first.backend.status(h)).toBe('stopped');
    const second = setup();
    const h2 = await second.backend.start(request);
    second.nomad.denyStop = true;
    const p2 = await second.backend.openProcess(h2, { executable: 'fixture' });
    await expect(p2.cancel()).rejects.toMatchObject({ code: 'cleanup' });
    await expect(p2.wait()).rejects.toMatchObject({ code: 'cleanup' });
    await expect(
      second.backend.openProcess(h2, { executable: 'fixture' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    second.nomad.denyStop = false;
    await second.backend.stop(h2);
  });

  it('bounds a stalled HTTP status operation independently of the host transport', async () => {
    const { backend, nomad } = setup({ lifecycleTimeoutMs: 35 });
    const handle = await backend.start(request);
    nomad.stallAllocationRead = true;
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'timeout',
    });
    nomad.stallAllocationRead = false;
    await backend.stop(handle);
  });

  it('reconciles startup timeout and blocks on a lost allocation until host recovery', async () => {
    const first = setup();
    first.nomad.noAllocation = true;
    await expect(
      first.backend.start({ ...request, timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(first.nomad.stops).toBe(1);
    const second = setup();
    const h = await second.backend.start(request);
    second.nomad.lostAllocation = true;
    await expect(second.backend.status(h)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(second.backend.stop(h)).rejects.toMatchObject({
      code: 'timeout',
    });
    await expect(second.backend.status(h)).rejects.toMatchObject({
      code: 'cleanup',
    });
  });

  it.each([
    'missing',
    'replacement',
    'unknown',
  ] as const)('keeps stopping custody when recorded allocation proof is %s', async (mode) => {
    const { backend, nomad, journal } = setup({ lifecycleTimeoutMs: 40 });
    const handle = await backend.start(request);
    if (mode === 'missing') {
      nomad.noAllocation = true;
    } else {
      nomad.alterAlloc =
        mode === 'replacement'
          ? { ID: '12345678-1234-1234-1234-123456789def' }
          : { ClientStatus: 'unknown' };
    }
    await expect(backend.stop(handle)).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(nomad.stops).toBe(1);
    expect(journal.records.get(handle.id)).toMatchObject({
      allocationId,
      state: 'stopping',
    });
    await expect(backend.status(handle)).rejects.toMatchObject({
      code: 'cleanup',
    });
    nomad.noAllocation = false;
    nomad.alterAlloc = undefined;
    await backend.stop(handle);
    expect(await backend.status(handle)).toBe('stopped');
  });
});
