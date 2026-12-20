import type { NomadExecSocket } from './nomad-types.js';
import {
  SandboxError,
  type SandboxExit,
  type SandboxProcess,
} from './types.js';

const frameBytes = 16 * 1024;

/** Single-consumer queue. A slow or abandoned consumer fails closed at the negotiated cap. */
class OutputQueue implements AsyncIterable<Uint8Array> {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private ended = false;
  private failure?: SandboxError;
  private wake?: () => void;
  private consumed = false;

  constructor(private readonly maxBytes: number) {}

  push(bytes: Uint8Array) {
    if (this.ended) throw new SandboxError('protocol');
    if (
      this.bytes + bytes.length > this.maxBytes ||
      this.chunks.length >= 1024
    ) {
      throw new SandboxError('output-limit');
    }
    if (bytes.length > 0) {
      this.chunks.push(bytes);
      this.bytes += bytes.length;
      this.wake?.();
    }
  }

  end(failure?: SandboxError) {
    this.ended = true;
    this.failure = failure;
    if (failure) {
      this.chunks = [];
      this.bytes = 0;
    }
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    if (this.consumed) throw new SandboxError('invalid');
    this.consumed = true;
    for (;;) {
      const chunk = this.chunks.shift();
      if (chunk) {
        this.bytes -= chunk.length;
        yield chunk;
      } else if (this.failure) {
        throw this.failure;
      } else if (this.ended) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
      }
    }
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SandboxError('protocol');
  return value as Record<string, unknown>;
}

function parseData(value: unknown): Uint8Array {
  if (
    typeof value !== 'string' ||
    value.length > 4 * 1024 * 1024 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  ) {
    throw new SandboxError('protocol');
  }
  return Buffer.from(value, 'base64');
}

export function createProcess(
  socket: NomadExecSocket,
  options: {
    timeoutMs: number;
    maxOutputBytes: number;
    maxBufferedBytes: number;
    heartbeatIntervalMs: number;
    cleanup: () => Promise<void>;
  },
): SandboxProcess {
  const stdout = new OutputQueue(options.maxBufferedBytes);
  const stderr = new OutputQueue(options.maxBufferedBytes);
  const started = Date.now();
  let settled = false;
  let writing = false;
  let inputClosed = false;
  let heartbeatSend: Promise<void> | undefined;
  let rejectPendingSend: ((error: SandboxError) => void) | undefined;
  let totalBytes = 0;
  let cleanup: Promise<void> | undefined;
  let resolveExit!: (exit: SandboxExit) => void;
  let rejectExit!: (error: SandboxError) => void;
  const exit = new Promise<SandboxExit>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  // A caller may consume streams before awaiting the exit promise.
  void exit.catch(() => {});

  function closeSocket() {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    rejectPendingSend?.(new SandboxError('disconnected'));
    try {
      socket.close();
    } catch {
      /* Cleanup relies on Nomad readback, not socket close. */
    }
  }

  function fail(reason: SandboxError): Promise<void> {
    if (cleanup) return cleanup;
    if (settled) return Promise.resolve();
    settled = true;
    closeSocket();
    stdout.end(reason);
    stderr.end(reason);
    cleanup = Promise.resolve()
      .then(options.cleanup)
      .then(
        () => {
          rejectExit(reason);
        },
        () => {
          const error = new SandboxError('cleanup');
          rejectExit(error);
          throw error;
        },
      );
    void cleanup.catch(() => {});
    return cleanup;
  }

  async function send(frame: string) {
    if (settled) throw new SandboxError('disconnected');
    // Writes and heartbeats share one send slot. Release its terminal callback
    // after each send so completed sends leave no reactions on the exit promise.
    try {
      await new Promise<void>((resolve, reject) => {
        rejectPendingSend = reject;
        socket.send(frame).then(resolve, reject);
      });
    } catch {
      await fail(new SandboxError('disconnected'));
      throw new SandboxError('disconnected');
    } finally {
      rejectPendingSend = undefined;
    }
  }

  const deadline = setTimeout(() => {
    void fail(new SandboxError('timeout'));
  }, options.timeoutMs);
  const heartbeat = setInterval(() => {
    if (!writing && !settled && !heartbeatSend) {
      heartbeatSend = send('{}')
        .catch(() => {})
        .finally(() => {
          heartbeatSend = undefined;
        });
    }
  }, options.heartbeatIntervalMs);

  function streamFrame(queue: OutputQueue, value: unknown) {
    const frame = object(value);
    if (frame.data !== undefined) {
      const bytes = parseData(frame.data);
      totalBytes += bytes.length;
      if (totalBytes > options.maxOutputBytes)
        throw new SandboxError('output-limit');
      queue.push(bytes);
    }
    if (frame.close === true) queue.end();
    else if (
      frame.data === undefined ||
      (frame.close !== undefined && frame.close !== false)
    )
      throw new SandboxError('protocol');
  }

  void (async () => {
    try {
      for await (const message of socket.messages) {
        if (settled) return;
        if (typeof message !== 'string' || message.length > 6 * 1024 * 1024)
          throw new SandboxError('protocol');
        const frame = object(JSON.parse(message));
        if (
          Object.keys(frame).some(
            (key) => !['stdout', 'stderr', 'exited', 'result'].includes(key),
          )
        )
          throw new SandboxError('protocol');
        if (frame.stdout !== undefined && frame.stdout !== null)
          streamFrame(stdout, frame.stdout);
        if (frame.stderr !== undefined && frame.stderr !== null)
          streamFrame(stderr, frame.stderr);
        if (frame.exited === true) {
          // Nomad omits zero exit codes when encoding its result object.
          const { exit_code: code = 0 } = object(frame.result);
          if (
            typeof code !== 'number' ||
            !Number.isSafeInteger(code) ||
            code < 0 ||
            code > 255
          )
            throw new SandboxError('protocol');
          settled = true;
          stdout.end();
          stderr.end();
          closeSocket();
          resolveExit({ exitCode: code, durationMs: Date.now() - started });
          return;
        }
        if (
          (frame.exited !== undefined && frame.exited !== false) ||
          (frame.result !== undefined && frame.result !== null)
        )
          throw new SandboxError('protocol');
      }
      await fail(new SandboxError('disconnected'));
    } catch (error) {
      await fail(
        error instanceof SandboxError ? error : new SandboxError('protocol'),
      );
    }
  })().catch(() => {});

  return {
    stdout,
    stderr,
    async writeInput(bytes) {
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.length > 16 * 1024 * 1024 ||
        inputClosed ||
        writing ||
        settled
      )
        throw new SandboxError('invalid');
      writing = true;
      try {
        await heartbeatSend;
        for (let offset = 0; offset < bytes.length; offset += frameBytes) {
          const data = Buffer.from(
            bytes.subarray(offset, offset + frameBytes),
          ).toString('base64');
          await send(JSON.stringify({ stdin: { data } }));
        }
      } finally {
        writing = false;
      }
    },
    async closeInput() {
      if (inputClosed || settled) return;
      if (writing || settled) throw new SandboxError('invalid');
      writing = true;
      inputClosed = true;
      try {
        await heartbeatSend;
        await send('{"stdin":{"close":true}}');
      } finally {
        writing = false;
      }
    },
    wait: () => exit,
    cancel: () => fail(new SandboxError('cancelled')),
  };
}
