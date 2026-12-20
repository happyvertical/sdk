import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket, { type RawData } from 'ws';
import type { NomadExecSocket, NomadTransport } from './nomad-types.js';
import { SandboxError } from './types.js';

export interface NomadTransportOptions {
  /** Explicit Nomad HTTP origin; no path, query, userinfo or fragments. */
  baseUrl: string;
  /** Resolve the host-owned Nomad ACL token for each request or upgrade. */
  resolveToken(signal: AbortSignal): string | Promise<string>;
  /** Trusted private CA for normal TLS certificate and hostname verification. */
  ca?: string | Uint8Array;
  /** For local fixtures only. Permits HTTP to literal 127.0.0.1 or [::1]. */
  allowInsecureLoopback?: boolean;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  sendTimeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxMessageBytes?: number;
  maxQueuedBytes?: number;
  maxQueuedMessages?: number;
}

type HttpMethod = 'GET' | 'POST' | 'DELETE';
const name = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const dispatchedJob =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\/dispatch-[a-zA-Z0-9_.-]{1,380}$/;
const allocation = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const selector = /^[a-zA-Z0-9][a-zA-Z0-9_.:@/+~-]{0,255}$/;
const digest = /^[a-f0-9]{64}$/;
const MiB = 1024 * 1024;

function invalid(): never {
  throw new SandboxError('invalid');
}
function denied(): never {
  throw new SandboxError('denied');
}
function limit(value: number | undefined, fallback: number, max: number) {
  const actual = value ?? fallback;
  if (!Number.isSafeInteger(actual) || actual < 1 || actual > max) invalid();
  return actual;
}

function approvedOrigin(options: NomadTransportOptions) {
  if (typeof options.baseUrl !== 'string') invalid();
  let url: URL;
  try {
    url = new URL(options.baseUrl);
  } catch {
    invalid();
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !/^https?:\/\/[^/?#]+\/?$/i.test(options.baseUrl) ||
    options.baseUrl.includes('\\') ||
    options.baseUrl.includes('@')
  )
    invalid();
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  // Compare the raw authority too, so alternate numeric IPv4 spellings cannot opt in.
  const literal = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(
    options.baseUrl,
  );
  if (
    url.protocol !== 'https:' &&
    !(options.allowInsecureLoopback === true && loopback && literal)
  )
    denied();
  return url;
}

function exactQuery(
  url: URL,
  expected: Record<string, (value: string) => boolean>,
) {
  if (url.searchParams.size !== Object.keys(expected).length) denied();
  for (const [key, check] of Object.entries(expected)) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !check(values[0])) denied();
  }
}
function execCommand(value: string) {
  try {
    const argv: unknown = JSON.parse(value);
    return (
      Buffer.byteLength(value) <= 160 * 1024 &&
      Array.isArray(argv) &&
      argv.length > 0 &&
      typeof argv[0] === 'string' &&
      argv[0].length > 0 &&
      argv.every(
        (arg) =>
          typeof arg === 'string' &&
          !arg.includes('\0') &&
          Buffer.byteLength(arg) <= 32 * 1024,
      )
    );
  } catch {
    return false;
  }
}
function approvedUrl(origin: URL, method: HttpMethod | 'EXEC', path: string) {
  if (
    typeof path !== 'string' ||
    path.length > 512 * 1024 ||
    !path.startsWith('/v1/') ||
    /[^!-~]/.test(path) ||
    path.includes('#') ||
    path.includes('\\')
  )
    denied();
  let url: URL;
  try {
    url = new URL(path, origin);
  } catch {
    denied();
  }
  const rawPath = path.split('?')[0];
  if (
    url.origin !== origin.origin ||
    url.pathname !== rawPath ||
    url.searchParams.toString() !== url.search.slice(1) ||
    url.hash ||
    url.username ||
    url.password
  )
    denied();
  const namespace = (value: string) => name.test(value);
  if (method === 'GET' && rawPath === '/v1/jobs') {
    exactQuery(url, {
      namespace,
      prefix: (value) =>
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\/dispatch-$/.test(value),
    });
    return url;
  }
  const job = /^\/v1\/job\/([^/]+)(\/dispatch|\/allocations)?$/.exec(rawPath);
  if (job) {
    let id: string;
    try {
      id = decodeURIComponent(job[1]);
    } catch {
      denied();
    }
    if (encodeURIComponent(id) !== job[1]) denied();
    if (method === 'POST' && job[2] === '/dispatch' && name.test(id))
      exactQuery(url, {
        namespace,
        idempotency_token: (value) => digest.test(value),
      });
    else if (
      method === 'GET' &&
      job[2] === '/allocations' &&
      dispatchedJob.test(id)
    )
      exactQuery(url, { namespace, all: (value) => value === 'true' });
    else if (method === 'GET' && !job[2] && dispatchedJob.test(id))
      exactQuery(url, { namespace });
    else if (method === 'DELETE' && !job[2] && dispatchedJob.test(id))
      exactQuery(url, { namespace, purge: (value) => value === 'false' });
    else denied();
    return url;
  }
  const alloc = /^\/v1\/allocation\/([^/]+)$/.exec(rawPath);
  if (method === 'GET' && alloc && allocation.test(alloc[1])) {
    exactQuery(url, { namespace });
    return url;
  }
  const exec = /^\/v1\/client\/allocation\/([^/]+)\/exec$/.exec(rawPath);
  if (method === 'EXEC' && exec && allocation.test(exec[1])) {
    exactQuery(url, {
      namespace,
      task: (value) => name.test(value),
      tty: (value) => value === 'false',
      command: execCommand,
    });
    return url;
  }
  denied();
}

function requestBytes(method: HttpMethod, body: unknown, maxBytes: number) {
  if (method !== 'POST') {
    if (body !== undefined) denied();
    return undefined;
  }
  if (
    !body ||
    typeof body !== 'object' ||
    !('Meta' in body) ||
    Object.keys(body).length !== 1
  )
    denied();
  const meta = body.Meta;
  if (
    !meta ||
    typeof meta !== 'object' ||
    !('scope_id' in meta) ||
    !('idempotency_key' in meta) ||
    !('request_fingerprint' in meta) ||
    Object.keys(meta).length !== 3 ||
    typeof meta.scope_id !== 'string' ||
    !selector.test(meta.scope_id) ||
    typeof meta.idempotency_key !== 'string' ||
    !selector.test(meta.idempotency_key) ||
    typeof meta.request_fingerprint !== 'string' ||
    !digest.test(meta.request_fingerprint)
  )
    denied();
  const payload = Buffer.from(
    JSON.stringify({
      Meta: {
        scope_id: meta.scope_id,
        idempotency_key: meta.idempotency_key,
        request_fingerprint: meta.request_fingerprint,
      },
    }),
  );
  if (payload.length > maxBytes) invalid();
  return payload;
}

async function bounded<T>(
  external: AbortSignal,
  ms: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (external.aborted) throw new SandboxError('cancelled');
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  external.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), ms);
  const failure = () =>
    new SandboxError(external.aborted ? 'cancelled' : 'timeout');
  const aborted = new Promise<never>((_resolve, reject) =>
    controller.signal.addEventListener('abort', () => reject(failure()), {
      once: true,
    }),
  );
  try {
    const result = await Promise.race([operation(controller.signal), aborted]);
    if (controller.signal.aborted) throw failure();
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw failure();
    if (error instanceof SandboxError) throw error;
    throw new SandboxError('unavailable');
  } finally {
    clearTimeout(timer);
    external.removeEventListener('abort', onAbort);
  }
}

class Socket implements NomadExecSocket {
  private queue: string[] = [];
  private queuedBytes = 0;
  private ended = false;
  private consumed = false;
  private failure?: SandboxError;
  private notify?: () => void;
  private pending = new Set<(error?: SandboxError) => void>();
  private sending = false;
  readonly messages: AsyncIterable<string>;

  constructor(
    private readonly ws: WebSocket,
    private readonly caps: {
      maxMessage: number;
      maxBytes: number;
      maxMessages: number;
      sendTimeout: number;
    },
  ) {
    this.messages = { [Symbol.asyncIterator]: () => this.read() };
    ws.on('message', (data, binary) => this.receive(data, binary));
    ws.on('error', (error: Error & { code?: string }) => {
      const code = [
        'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH',
        'WS_ERR_TOO_MANY_BUFFERED_PARTS',
      ].includes(error.code ?? '')
        ? 'output-limit'
        : 'disconnected';
      this.end(new SandboxError(code));
    });
    ws.on('close', () => this.end());
    ws.on('ping', (data) => {
      void this.write(data.length, (done) =>
        ws.pong(data, undefined, done),
      ).catch(() => {});
    });
  }
  private receive(data: RawData, binary: boolean) {
    if (this.ended) return;
    if (binary || !Buffer.isBuffer(data)) {
      this.end(new SandboxError('protocol'));
      return;
    }
    if (
      data.length > this.caps.maxMessage ||
      this.queuedBytes + data.length > this.caps.maxBytes ||
      this.queue.length >= this.caps.maxMessages
    ) {
      this.end(new SandboxError('output-limit'));
      return;
    }
    this.queuedBytes += data.length;
    this.queue.push(data.toString('utf8'));
    this.notify?.();
  }
  private end(error?: SandboxError) {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    if (error) {
      this.queue = [];
      this.queuedBytes = 0;
      this.ws.terminate();
    }
    for (const finish of this.pending)
      finish(error ?? new SandboxError('disconnected'));
    this.notify?.();
  }
  private async *read(): AsyncGenerator<string> {
    if (this.consumed) throw new SandboxError('invalid');
    this.consumed = true;
    for (;;) {
      const message = this.queue.shift();
      if (message !== undefined) {
        this.queuedBytes -= Buffer.byteLength(message);
        yield message;
      } else if (this.failure) throw this.failure;
      else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.notify = resolve;
        });
    }
  }
  private async write(
    size: number,
    send: (done: (error?: Error) => void) => void,
  ) {
    if (this.ended || this.ws.readyState !== WebSocket.OPEN)
      throw new SandboxError('disconnected');
    if (
      this.pending.size >= 2 ||
      this.ws.bufferedAmount + size + 32 > this.caps.maxBytes
    ) {
      const error = new SandboxError('output-limit');
      this.end(error);
      throw error;
    }
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: SandboxError) => {
        if (!this.pending.delete(finish)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => this.end(new SandboxError('timeout')),
        this.caps.sendTimeout,
      );
      this.pending.add(finish);
      try {
        send((error) => {
          if (error) this.end(new SandboxError('disconnected'));
          else finish();
        });
      } catch {
        this.end(new SandboxError('disconnected'));
      }
    });
  }
  async send(frame: string) {
    if (typeof frame !== 'string' || this.sending)
      throw new SandboxError('invalid');
    const size = Buffer.byteLength(frame);
    if (size > this.caps.maxMessage) throw new SandboxError('output-limit');
    this.sending = true;
    try {
      await this.write(size, (done) =>
        this.ws.send(frame, { binary: false, compress: false }, done),
      );
    } finally {
      this.sending = false;
    }
  }
  close() {
    this.end(new SandboxError('disconnected'));
  }
}

/** Concrete host-only authenticated transport for the SDK Nomad sandbox backend. */
export function createNomadTransport(
  options: NomadTransportOptions,
): NomadTransport {
  const origin = approvedOrigin(options);
  if (typeof options.resolveToken !== 'function') invalid();
  const requestTimeout = limit(options.requestTimeoutMs, 30_000, 600_000);
  const handshakeTimeout = limit(options.handshakeTimeoutMs, 15_000, 600_000);
  const sendTimeout = limit(options.sendTimeoutMs, 15_000, 600_000);
  const maxRequest = limit(options.maxRequestBytes, 64 * 1024, MiB);
  const maxResponse = limit(options.maxResponseBytes, 4 * MiB, 32 * MiB);
  const maxMessage = limit(options.maxMessageBytes, MiB, 6 * MiB);
  const maxBytes = limit(options.maxQueuedBytes, 2 * MiB, 32 * MiB);
  const maxMessages = limit(options.maxQueuedMessages, 1024, 4096);
  const secure = {
    rejectUnauthorized: true,
    ...(options.ca === undefined
      ? {}
      : {
          ca:
            typeof options.ca === 'string'
              ? options.ca
              : Buffer.from(options.ca),
        }),
    agent: false as const,
    maxHeaderSize: 16 * 1024,
  };
  async function token(signal: AbortSignal) {
    let value: string;
    try {
      value = await options.resolveToken(signal);
    } catch {
      denied();
    }
    if (signal.aborted) throw new SandboxError('cancelled');
    if (typeof value !== 'string' || !/^[!-~]{1,4096}$/.test(value)) denied();
    return value;
  }
  return {
    async request(method, path, signal, body) {
      const url = approvedUrl(origin, method, path);
      const payload = requestBytes(method, body, maxRequest);
      return bounded(signal, requestTimeout, async (deadline) => {
        const credential = await token(deadline);
        return new Promise((resolve, reject) => {
          const fail = (
            code: 'denied' | 'unavailable' | 'output-limit' | 'protocol',
          ) => reject(new SandboxError(code));
          const request = (
            url.protocol === 'https:' ? httpsRequest : httpRequest
          )(
            url,
            {
              ...secure,
              signal: deadline,
              method,
              headers: {
                'X-Nomad-Token': credential,
                Accept: 'application/json',
                'Accept-Encoding': 'identity',
                ...(payload
                  ? {
                      'Content-Type': 'application/json',
                      'Content-Length': payload.length,
                    }
                  : {}),
              },
            },
            (response) => {
              const status = response.statusCode ?? 0;
              response.on('error', () => fail('unavailable'));
              if (status >= 300 && status < 400) {
                fail('denied');
                response.destroy();
                return;
              }
              if (status < 200 || status >= 300) {
                resolve({ status, body: undefined });
                response.destroy();
                return;
              }
              if (
                response.headers['content-encoding'] &&
                response.headers['content-encoding'] !== 'identity'
              ) {
                fail('protocol');
                response.destroy();
                return;
              }
              const length = Number(response.headers['content-length']);
              if (Number.isFinite(length) && length > maxResponse) {
                fail('output-limit');
                response.destroy();
                return;
              }
              const chunks: Buffer[] = [];
              let bytes = 0;
              response.on('data', (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > maxResponse || chunks.length >= 4096) {
                  fail('output-limit');
                  response.destroy();
                  return;
                }
                chunks.push(chunk);
              });
              response.on('end', () => {
                try {
                  resolve({
                    status,
                    body: bytes
                      ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
                      : undefined,
                  });
                } catch {
                  fail('protocol');
                }
              });
            },
          );
          request.on('error', () => fail('unavailable'));
          request.end(payload);
        });
      });
    },
    async openExec(path, signal) {
      const url = approvedUrl(origin, 'EXEC', path);
      url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
      return bounded(signal, handshakeTimeout, async (deadline) => {
        const credential = await token(deadline);
        return new Promise((resolve, reject) => {
          const wsOptions = {
            ...secure,
            headers: { 'X-Nomad-Token': credential },
            followRedirects: false,
            perMessageDeflate: false,
            maxPayload: maxMessage,
            maxBufferedChunks: 1024,
            maxFragments: 1024,
            autoPong: false,
            handshakeTimeout,
            skipUTF8Validation: false,
            closeTimeout: 1000,
          };
          const ws = new WebSocket(url, wsOptions);
          const socket = new Socket(ws, {
            maxMessage,
            maxBytes,
            maxMessages,
            sendTimeout,
          });
          const cleanup = () => {
            deadline.removeEventListener('abort', abort);
            ws.off('open', open);
            ws.off('close', disconnected);
            ws.off('error', disconnected);
            ws.off('unexpected-response', unexpected);
          };
          const fail = (error: SandboxError) => {
            cleanup();
            ws.terminate();
            reject(error);
          };
          const abort = () => fail(new SandboxError('timeout'));
          const disconnected = () => fail(new SandboxError('disconnected'));
          const unexpected = (
            _request: import('node:http').ClientRequest,
            response: import('node:http').IncomingMessage,
          ) => {
            response.destroy();
            fail(new SandboxError('denied'));
          };
          const open = () => {
            cleanup();
            if (deadline.aborted) fail(new SandboxError('timeout'));
            else resolve(socket);
          };
          deadline.addEventListener('abort', abort, { once: true });
          ws.once('open', open);
          ws.once('error', disconnected);
          ws.once('close', disconnected);
          ws.once('unexpected-response', unexpected);
        });
      });
    },
  };
}
