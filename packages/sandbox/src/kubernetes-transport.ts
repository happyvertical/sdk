import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket, { type RawData } from 'ws';
import type {
  KubernetesExecSocket,
  KubernetesTransport,
} from './kubernetes.js';
import { SandboxError } from './types.js';

export interface KubernetesTransportOptions {
  /** Explicit Kubernetes API server HTTP/HTTPS origin; no path, query, userinfo or fragments. */
  baseUrl: string;
  /** Resolve the host-owned Bearer token for each request or WebSocket upgrade. */
  resolveToken(signal: AbortSignal): string | Promise<string>;
  /** Trusted cluster CA for TLS certificate and hostname verification. */
  ca?: string | Uint8Array;
  /** For local test fixtures only. Permits HTTP to literal 127.0.0.1 or [::1]. */
  allowInsecureLoopback?: boolean;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  sendTimeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxLogBytes?: number;
  maxMessageBytes?: number;
  maxQueuedBytes?: number;
  maxQueuedMessages?: number;
}

type HttpMethod = 'GET' | 'POST' | 'DELETE';

const k8sName = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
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

function approvedOrigin(options: KubernetesTransportOptions): URL {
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
  ) {
    invalid();
  }
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  const literal = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(
    options.baseUrl,
  );
  if (
    url.protocol !== 'https:' &&
    !(options.allowInsecureLoopback === true && loopback && literal)
  ) {
    denied();
  }
  return url;
}

function approvedUrl(
  origin: URL,
  method: HttpMethod | 'EXEC',
  path: string,
  maxLogBytes: number,
): { url: URL; isLog: boolean } {
  if (
    typeof path !== 'string' ||
    path.length > 512 * 1024 ||
    !path.startsWith('/api/v1/namespaces/') ||
    /[^!-~]/.test(path) ||
    path.includes('#') ||
    path.includes('\\')
  ) {
    denied();
  }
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
    url.hash ||
    url.username ||
    url.password
  ) {
    denied();
  }

  const podsCreate = /^\/api\/v1\/namespaces\/([^/]+)\/pods$/.exec(rawPath);
  if (podsCreate && method === 'POST') {
    if (!k8sName.test(podsCreate[1]) || url.searchParams.size !== 0) denied();
    return { url, isLog: false };
  }

  const podItem =
    /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)(\/log|\/exec)?$/.exec(
      rawPath,
    );
  if (!podItem) denied();
  const [, ns, podName, subresource] = podItem;
  if (!k8sName.test(ns) || !k8sName.test(podName)) denied();

  if (!subresource) {
    if (method === 'GET') {
      if (url.searchParams.size !== 0) denied();
      return { url, isLog: false };
    }
    if (method === 'DELETE') {
      for (const key of url.searchParams.keys()) {
        if (key !== 'gracePeriodSeconds') denied();
      }
      const grace = url.searchParams.getAll('gracePeriodSeconds');
      if (grace.length > 1 || (grace.length === 1 && !/^\d+$/.test(grace[0]))) {
        denied();
      }
      return { url, isLog: false };
    }
    denied();
  }

  if (subresource === '/log' && method === 'GET') {
    const allowed = new Set(['container', 'tailLines', 'limitBytes']);
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key)) denied();
    }
    const container = url.searchParams.getAll('container');
    if (container.length !== 1 || !k8sName.test(container[0])) denied();
    const limitBytesValues = url.searchParams.getAll('limitBytes');
    if (limitBytesValues.length !== 1) denied();
    const lb = Number(limitBytesValues[0]);
    if (!Number.isSafeInteger(lb) || lb < 1 || lb > maxLogBytes) denied();
    const tailValues = url.searchParams.getAll('tailLines');
    if (tailValues.length > 1) denied();
    if (tailValues.length === 1) {
      const tl = Number(tailValues[0]);
      if (!Number.isSafeInteger(tl) || tl < 1 || tl > 1000) denied();
    }
    return { url, isLog: true };
  }

  if (subresource === '/exec' && method === 'EXEC') {
    const allowed = new Set([
      'container',
      'stdin',
      'stdout',
      'stderr',
      'tty',
      'command',
    ]);
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key)) denied();
    }
    const container = url.searchParams.getAll('container');
    const stdin = url.searchParams.getAll('stdin');
    const stdout = url.searchParams.getAll('stdout');
    const stderr = url.searchParams.getAll('stderr');
    const tty = url.searchParams.getAll('tty');
    const commands = url.searchParams.getAll('command');
    if (
      container.length !== 1 ||
      !k8sName.test(container[0]) ||
      stdin.length !== 1 ||
      stdin[0] !== 'true' ||
      stdout.length !== 1 ||
      stdout[0] !== 'true' ||
      stderr.length !== 1 ||
      stderr[0] !== 'true' ||
      tty.length !== 1 ||
      tty[0] !== 'false' ||
      commands.length === 0 ||
      commands.some(
        (arg) => arg.includes('\0') || Buffer.byteLength(arg) > 32 * 1024,
      )
    ) {
      denied();
    }
    return { url, isLog: false };
  }

  denied();
}

function requestBytes(
  method: HttpMethod,
  body: unknown,
  maxBytes: number,
): Buffer | undefined {
  if (method !== 'POST') {
    if (body !== undefined) denied();
    return undefined;
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    (body as Record<string, unknown>).kind !== 'Pod' ||
    (body as Record<string, unknown>).apiVersion !== 'v1'
  ) {
    denied();
  }
  const payload = Buffer.from(JSON.stringify(body));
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

class BinaryExecSocket implements KubernetesExecSocket {
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private ended = false;
  private consumed = false;
  private failure?: SandboxError;
  private notify?: () => void;
  private pending = new Set<(error?: SandboxError) => void>();
  private sending = false;
  readonly messages: AsyncIterable<Uint8Array>;
  readonly protocol: string;

  constructor(
    private readonly ws: WebSocket,
    private readonly caps: {
      maxMessage: number;
      maxBytes: number;
      maxMessages: number;
      sendTimeout: number;
    },
  ) {
    this.protocol = ws.protocol || 'v5.channel.k8s.io';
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
    if (!binary || !Buffer.isBuffer(data)) {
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
    this.queue.push(new Uint8Array(data));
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
    for (const finish of this.pending) {
      finish(error ?? new SandboxError('disconnected'));
    }
    this.notify?.();
  }

  private async *read(): AsyncGenerator<Uint8Array> {
    if (this.consumed) throw new SandboxError('invalid');
    this.consumed = true;
    for (;;) {
      const message = this.queue.shift();
      if (message !== undefined) {
        this.queuedBytes -= message.byteLength;
        yield message;
      } else if (this.failure) {
        throw this.failure;
      } else if (this.ended) {
        return;
      } else {
        await new Promise<void>((resolveWait) => {
          this.notify = resolveWait;
        });
      }
    }
  }

  private async write(
    size: number,
    send: (done: (error?: Error) => void) => void,
  ) {
    if (this.ended || this.ws.readyState !== WebSocket.OPEN) {
      throw new SandboxError('disconnected');
    }
    if (
      this.pending.size >= 2 ||
      this.ws.bufferedAmount + size + 32 > this.caps.maxBytes
    ) {
      const error = new SandboxError('output-limit');
      this.end(error);
      throw error;
    }
    return new Promise<void>((resolveWrite, rejectWrite) => {
      const finish = (error?: SandboxError) => {
        if (!this.pending.delete(finish)) return;
        clearTimeout(timer);
        if (error) rejectWrite(error);
        else resolveWrite();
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

  async send(frame: Uint8Array) {
    if (!(frame instanceof Uint8Array) || this.sending) {
      throw new SandboxError('invalid');
    }
    if (frame.byteLength > this.caps.maxMessage) {
      throw new SandboxError('output-limit');
    }
    this.sending = true;
    try {
      await this.write(frame.byteLength, (done) =>
        this.ws.send(frame, { binary: true, compress: false }, done),
      );
    } finally {
      this.sending = false;
    }
  }

  close() {
    this.end(new SandboxError('disconnected'));
  }
}

/** Concrete authenticated Kubernetes API server HTTP + WebSocket transport. */
export function createKubernetesTransport(
  options: KubernetesTransportOptions,
): KubernetesTransport {
  const origin = approvedOrigin(options);
  if (typeof options.resolveToken !== 'function') invalid();
  const requestTimeout = limit(options.requestTimeoutMs, 30_000, 600_000);
  const handshakeTimeout = limit(options.handshakeTimeoutMs, 15_000, 600_000);
  const sendTimeout = limit(options.sendTimeoutMs, 15_000, 600_000);
  const maxRequest = limit(options.maxRequestBytes, 256 * 1024, 4 * MiB);
  const maxResponse = limit(options.maxResponseBytes, 4 * MiB, 32 * MiB);
  const maxLogBytes = limit(options.maxLogBytes, 64 * 1024, MiB);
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
    if (typeof value !== 'string' || !/^[!-~]{1,8192}$/.test(value)) denied();
    return value;
  }

  return {
    async request(method, path, signal, body) {
      const { url, isLog } = approvedUrl(origin, method, path, maxLogBytes);
      const payload = requestBytes(method, body, maxRequest);
      const responseCap = isLog
        ? Math.min(maxResponse, maxLogBytes)
        : maxResponse;

      return bounded(signal, requestTimeout, async (deadline) => {
        const credential = await token(deadline);
        return new Promise((resolveReq, rejectReq) => {
          const fail = (
            code: 'denied' | 'unavailable' | 'output-limit' | 'protocol',
          ) => rejectReq(new SandboxError(code));
          const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
            url,
            {
              ...secure,
              signal: deadline,
              method,
              headers: {
                authorization: `Bearer ${credential}`,
                accept: isLog ? 'text/plain' : 'application/json',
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
                resolveReq({ status, body: undefined });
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
              if (Number.isFinite(length) && length > responseCap) {
                fail('output-limit');
                response.destroy();
                return;
              }
              const chunks: Buffer[] = [];
              let bytes = 0;
              response.on('data', (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > responseCap || chunks.length >= 4096) {
                  fail('output-limit');
                  response.destroy();
                  return;
                }
                chunks.push(chunk);
              });
              response.on('end', () => {
                try {
                  if (isLog) {
                    resolveReq({
                      status,
                      body: bytes ? Buffer.concat(chunks).toString('utf8') : '',
                    });
                    return;
                  }
                  resolveReq({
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
          req.on('error', () => fail('unavailable'));
          req.end(payload);
        });
      });
    },

    async openExec(path, signal) {
      const { url } = approvedUrl(origin, 'EXEC', path, maxLogBytes);
      url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
      return bounded(signal, handshakeTimeout, async (deadline) => {
        const credential = await token(deadline);
        return new Promise((resolveSocket, rejectSocket) => {
          const wsOptions = {
            ...secure,
            headers: { authorization: `Bearer ${credential}` },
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
          const ws = new WebSocket(url, ['v5.channel.k8s.io'], wsOptions);
          const socket = new BinaryExecSocket(ws, {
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
            rejectSocket(error);
          };
          const abort = () => fail(new SandboxError('timeout'));
          const disconnected = (err?: Error) =>
            fail(
              new SandboxError(
                err?.message?.toLowerCase().includes('subprotocol')
                  ? 'protocol'
                  : 'disconnected',
              ),
            );
          const unexpected = (
            _request: import('node:http').ClientRequest,
            response: import('node:http').IncomingMessage,
          ) => {
            response.destroy();
            fail(new SandboxError('denied'));
          };
          const open = () => {
            cleanup();
            if (deadline.aborted) {
              fail(new SandboxError('timeout'));
              return;
            }
            if (ws.protocol !== 'v5.channel.k8s.io') {
              fail(new SandboxError('protocol'));
              return;
            }
            resolveSocket(socket);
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
