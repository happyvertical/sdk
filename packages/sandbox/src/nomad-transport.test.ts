import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  createNomadSandboxBackend,
  createNomadTransport,
  type NomadSandboxJournal,
  type NomadSandboxRecord,
  type NomadTransportOptions,
} from './index.js';

const token = 'fixture-acl-private-value';
const alloc = '12345678-1234-1234-1234-123456789abc';
const jobId = 'parent/dispatch-123';
const jobPath = `/v1/job/${encodeURIComponent(jobId)}`;
const namespace = 'test-scope';
const requestPath = `/v1/allocation/${alloc}?namespace=${namespace}`;
const execPath = `/v1/client/allocation/${alloc}/exec?${new URLSearchParams({ namespace, task: 'worker', tty: 'false', command: JSON.stringify(['echo', 'literal; $PATH']) })}`;
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});
const signal = () => new AbortController().signal;

/** Ephemeral loopback-only identity. Never persist a TLS key in the repository. */
function fixtureTls() {
  const directory = mkdtempSync(join(tmpdir(), 'sandbox-transport-tls-'));
  const key = join(directory, 'fixture-key.pem');
  const cert = join(directory, 'fixture-cert.pem');
  const config = join(directory, 'fixture.cnf');
  try {
    writeFileSync(
      config,
      '[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=Nomad loopback test only\n[extensions]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nsubjectAltName=IP:127.0.0.1\n',
    );
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-sha256',
          '-days',
          '1',
          '-keyout',
          key,
          '-out',
          cert,
          '-config',
          config,
        ],
        { stdio: 'ignore' },
      );
    } catch {
      throw new Error(
        'OpenSSL is required to create the isolated Nomad transport test CA',
      );
    }
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function fixture(tls?: { key: Buffer; cert: Buffer }) {
  const calls: {
    method?: string;
    path?: string;
    token?: string | string[];
    body?: string;
  }[] = [];
  const upgrades: {
    path?: string;
    token?: string | string[];
    extension?: string | string[];
  }[] = [];
  const wsServer = new WebSocketServer({ noServer: true });
  const server = tls ? createSecureServer(tls) : createServer();
  let onHttp = (
    _req: IncomingMessage,
    response: ServerResponse,
    _body: string,
  ) => {
    response.end('{}');
  };
  let onUpgrade = (_req: IncomingMessage): 'accept' | 'redirect' | 'stall' =>
    'accept';
  let onSocket = (_socket: WebSocket) => {};
  let socket: WebSocket | undefined;
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', (connection) => {
    sockets.add(connection);
    connection.on('close', () => sockets.delete(connection));
  });
  server.on('request', async (req, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({
      method: req.method,
      path: req.url,
      token: req.headers['x-nomad-token'],
      body,
    });
    onHttp(req, response, body);
  });
  let redirectLocation = '';
  server.on('upgrade', (req, conn, head) => {
    upgrades.push({
      path: req.url,
      token: req.headers['x-nomad-token'],
      extension: req.headers['sec-websocket-extensions'],
    });
    const decision = onUpgrade(req);
    if (decision === 'stall') return;
    if (decision === 'redirect') {
      conn.end(
        `HTTP/1.1 302 Found\r\nLocation: ${redirectLocation}\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    wsServer.handleUpgrade(req, conn, head, (ws) => {
      socket = ws;
      onSocket(ws);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `${tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
  disposers.push(async () => {
    for (const conn of sockets) conn.destroy();
    for (const ws of wsServer.clients) ws.terminate();
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    calls,
    upgrades,
    baseUrl,
    socket: () => socket!,
    onHttp: (handler: typeof onHttp) => {
      onHttp = handler;
    },
    onUpgrade: (handler: typeof onUpgrade) => {
      onUpgrade = handler;
    },
    onSocket: (handler: typeof onSocket) => {
      onSocket = handler;
    },
    redirect: (location: string) => {
      redirectLocation = location;
    },
    transport: (options: Partial<NomadTransportOptions> = {}) =>
      createNomadTransport({
        baseUrl,
        allowInsecureLoopback: true,
        resolveToken: async () => token,
        ...options,
      }),
  };
}

function journal(): NomadSandboxJournal {
  let record: NomadSandboxRecord | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    withLock: <T>(
      _id: string,
      action: (
        record: NomadSandboxRecord | undefined,
        save: (record: NomadSandboxRecord) => Promise<void>,
      ) => Promise<T>,
    ) => {
      const result = tail
        .catch(() => {})
        .then(() =>
          action(structuredClone(record), async (next) => {
            record = structuredClone(next);
          }),
        );
      tail = result;
      return result;
    },
  };
}

async function drain(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

describe('concrete Nomad transport', () => {
  it('composes with the real backend and transports authenticated HTTP and incremental non-TTY WebSocket frames', async () => {
    const f = await fixture();
    let job: Record<string, unknown> | undefined;
    const allocation = () => ({
      ID: alloc,
      Namespace: namespace,
      JobID: jobId,
      Job: job,
      TaskGroup: 'worker',
      DesiredStatus: job?.Stop ? 'stop' : 'run',
      ClientStatus: job?.Stop ? 'complete' : 'running',
      TaskStates: { worker: { State: job?.Stop ? 'dead' : 'running' } },
    });
    f.onHttp((req, res, body) => {
      const path = new URL(req.url!, f.baseUrl).pathname;
      if (path === '/v1/job/parent/dispatch') {
        job = {
          ID: jobId,
          Namespace: namespace,
          ParentID: 'parent',
          Dispatched: true,
          Stop: false,
          Meta: JSON.parse(body).Meta,
        };
        res.end(JSON.stringify({ DispatchedJobID: jobId }));
      } else if (path === `${jobPath}/allocations`)
        res.end(JSON.stringify([allocation()]));
      else if (path === jobPath && req.method === 'DELETE') {
        job!.Stop = true;
        res.end('{}');
      } else if (path === jobPath) res.end(JSON.stringify(job));
      else if (path === `/v1/allocation/${alloc}`)
        res.end(JSON.stringify(allocation()));
      else {
        res.statusCode = 404;
        res.end();
      }
    });
    f.onSocket((ws) =>
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString());
        if (frame.stdin?.data) {
          ws.send(JSON.stringify({ stdout: { data: frame.stdin.data } }));
          ws.send(
            JSON.stringify({
              stderr: { data: Buffer.from('ack').toString('base64') },
            }),
          );
        }
        if (frame.stdin?.close) {
          ws.send('{"stdout":{"close":true}}');
          ws.send('{"stderr":{"close":true}}');
          ws.send('{"exited":true,"result":{"exit_code":0}}');
        }
      }),
    );
    const backend = createNomadSandboxBackend({
      transport: f.transport(),
      journal: journal(),
      authorize: async () => true,
      profiles: {
        image: {
          namespace,
          taskGroup: 'worker',
          task: 'worker',
          parentJobId: 'parent',
          workspaceRoot: '/workspace',
          helperExecutable: '/bin/helper',
        },
      },
      pollIntervalMs: 5,
      lifecycleTimeoutMs: 2000,
    });
    const h = await backend.start({
      scopeId: 'job',
      idempotencyKey: 'attempt',
      imageRef: 'image',
      workspaceRef: 'workspace',
      credentialRef: 'opaque-reference',
    });
    const proc = await backend.openProcess(h, {
      executable: 'echo',
      argv: ['literal; $PATH'],
    });
    const stdout = proc.stdout[Symbol.asyncIterator]();
    const stderr = drain(proc.stderr);
    await proc.writeInput(Buffer.from('first'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('first');
    await proc.writeInput(Buffer.from('second'));
    expect(Buffer.from((await stdout.next()).value!).toString()).toBe('second');
    await proc.closeInput();
    expect((await stdout.next()).done).toBe(true);
    expect(await stderr).toBe('ackack');
    expect(await proc.wait()).toMatchObject({ exitCode: 0 });
    expect(await backend.status(h)).toBe('running');
    f.onSocket((ws) => ws.send('invalid-json'));
    const malformed = await backend.openProcess(h, {
      executable: 'echo',
      argv: ['literal; $PATH'],
    });
    await expect(malformed.wait()).rejects.toMatchObject({ code: 'protocol' });
    expect(await backend.status(h)).toBe('stopped');
    await backend.stop(h);
    expect(f.calls.every((call) => call.token === token)).toBe(true);
    expect(f.upgrades).toEqual([
      { path: execPath, token, extension: undefined },
      { path: execPath, token, extension: undefined },
    ]);
    expect(
      JSON.stringify(f.calls.map(({ path, body }) => ({ path, body }))),
    ).not.toContain(token);
    expect(f.calls[0].body).not.toContain('opaque-reference');
  });

  it('denies unapproved origin, method, traversal, query and dispatch payload before resolving a token', async () => {
    const f = await fixture();
    let resolutions = 0;
    const resolveToken = () => {
      resolutions++;
      return token;
    };
    for (const baseUrl of [
      f.baseUrl,
      'http://localhost',
      'http://2130706433',
      'https://name:pw@example.test',
      'https://example.test/path',
      'https://example.test/#secret',
      'https://example.test?token=secret',
    ])
      expect(() => createNomadTransport({ baseUrl, resolveToken })).toThrow();
    const client = f.transport({ resolveToken });
    for (const path of [
      `${f.baseUrl}${requestPath}`,
      '//127.0.0.1/v1/jobs',
      '/v1/../v1/jobs',
      '/v1/job/%2e%2e?namespace=test-scope',
      `${requestPath}&token=${token}`,
      requestPath.replace('test-scope', '*'),
      `${requestPath}&namespace=other`,
      '/v1/agent/self?namespace=test-scope',
    ])
      await expect(client.request('GET', path, signal())).rejects.toMatchObject(
        { code: 'denied' },
      );
    await expect(
      client.request(
        'DELETE',
        '/v1/job/parent?namespace=test-scope&purge=false',
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      client.request(
        'POST',
        `/v1/job/parent/dispatch?namespace=test-scope&idempotency_token=${'a'.repeat(64)}`,
        signal(),
        { Payload: token },
      ),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      client.openExec(execPath.replace('tty=false', 'tty=true'), signal()),
    ).rejects.toMatchObject({ code: 'denied' });
    expect(f.calls).toHaveLength(0);
    expect(f.upgrades).toHaveLength(0);
    expect(resolutions).toBe(0);
  });

  it('uses TLS certificate validation for both HTTP and upgrade and permits an explicit trusted fixture CA', async () => {
    const tls = fixtureTls();
    const { cert } = tls;
    const f = await fixture(tls);
    const withoutCa = f.transport();
    await expect(
      withoutCa.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(withoutCa.openExec(execPath, signal())).rejects.toMatchObject({
      code: 'disconnected',
    });
    expect(f.calls).toHaveLength(0);
    expect(f.upgrades).toHaveLength(0);
    const trusted = f.transport({ ca: cert });
    expect(await trusted.request('GET', requestPath, signal())).toEqual({
      status: 200,
      body: {},
    });
    const socket = await trusted.openExec(execPath, signal());
    expect(f.calls[0].token).toBe(token);
    expect(f.upgrades[0].token).toBe(token);
    socket.close();
  });

  it('refuses HTTP and WebSocket redirects without sending credentials to their destination', async () => {
    const origin = await fixture();
    const target = await fixture();
    origin.onHttp((_req, response) => {
      response.writeHead(302, { Location: `${target.baseUrl}${requestPath}` });
      response.end(token);
    });
    origin.redirect(`${target.baseUrl}${execPath}`.replace('http:', 'ws:'));
    origin.onUpgrade(() => 'redirect');
    const client = origin.transport();
    for (const result of [
      client.request('GET', requestPath, signal()),
      client.openExec(execPath, signal()),
    ])
      await expect(result).rejects.toMatchObject({
        code: 'denied',
        message: 'Sandbox denied',
      });
    expect(origin.calls[0].token).toBe(token);
    expect(origin.upgrades[0].token).toBe(token);
    expect(target.calls).toHaveLength(0);
    expect(target.upgrades).toHaveLength(0);
  });

  it('refreshes token through custody and bounds oversized, malformed, HTTP failure and aborted response', async () => {
    const f = await fixture();
    let count = 0;
    const client = f.transport({
      resolveToken: () => `${token}-${++count}`,
      maxResponseBytes: 64,
      requestTimeoutMs: 100,
    });
    expect(await client.request('GET', requestPath, signal())).toEqual({
      status: 200,
      body: {},
    });
    expect(await client.request('GET', requestPath, signal())).toEqual({
      status: 200,
      body: {},
    });
    expect(f.calls.map((call) => call.token)).toEqual([
      `${token}-1`,
      `${token}-2`,
    ]);
    f.onHttp((_req, response) => {
      response.write('x'.repeat(40));
      response.end('x'.repeat(40));
    });
    await expect(
      client.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({
      code: 'output-limit',
      message: 'Sandbox output-limit',
    });
    f.onHttp((_req, response) => {
      response.end(token);
    });
    await expect(
      client.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({ code: 'protocol', message: 'Sandbox protocol' });
    f.onHttp((_req, response) => {
      response.writeHead(403);
      response.end(token);
    });
    expect(await client.request('GET', requestPath, signal())).toEqual({
      status: 403,
      body: undefined,
    });
    f.onHttp(() => {});
    await expect(
      client.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({ code: 'timeout' });
    const controller = new AbortController();
    let seen!: () => void;
    const started = new Promise<void>((resolve) => {
      seen = resolve;
    });
    f.onHttp(() => seen());
    const pending = client.request('GET', requestPath, controller.signal);
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    const denied = f.transport({
      resolveToken: () => {
        throw Error(token);
      },
    });
    await expect(
      denied.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({ message: 'Sandbox denied' });
    const invalidHeader = f.transport({
      resolveToken: () => `${token}\r\nX-Other: blocked`,
    });
    await expect(
      invalidHeader.request('GET', requestPath, signal()),
    ).rejects.toMatchObject({ message: 'Sandbox denied' });
  });

  it('bounds WebSocket frames, fragmented messages, slow consumer queues and disconnection', async () => {
    for (const mode of ['fragment', 'binary', 'queue', 'bytes', 'disconnect']) {
      const f = await fixture();
      const client = f.transport({
        maxMessageBytes: 40,
        maxQueuedMessages: mode === 'bytes' ? 8 : 2,
        maxQueuedBytes: 100,
      });
      const socket = await client.openExec(execPath, signal());
      if (mode === 'fragment') {
        f.socket().send('a'.repeat(25), { fin: false });
        f.socket().send('b'.repeat(25), { fin: true });
      } else if (mode === 'binary')
        f.socket().send(Buffer.from('unexpected'), { binary: true });
      else if (mode === 'queue') {
        f.socket().send('one');
        f.socket().send('two');
        f.socket().send('three');
      } else if (mode === 'bytes') {
        f.socket().send('x'.repeat(40));
        f.socket().send('x'.repeat(40));
        f.socket().send('x'.repeat(40));
      } else f.socket().terminate();
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      if (mode === 'disconnect')
        expect(await socket.messages[Symbol.asyncIterator]().next()).toEqual({
          done: true,
          value: undefined,
        });
      else
        await expect(
          socket.messages[Symbol.asyncIterator]().next(),
        ).rejects.toMatchObject({
          code: mode === 'binary' ? 'protocol' : 'output-limit',
        });
      socket.close();
    }
  });

  it('times out a large outgoing message when a loopback peer stops reading', async () => {
    const f = await fixture();
    f.onSocket((ws) => ws.pause());
    const client = f.transport({
      maxMessageBytes: 6 * 1024 * 1024,
      maxQueuedBytes: 8 * 1024 * 1024,
      sendTimeoutMs: 50,
    });
    const socket = await client.openExec(execPath, signal());
    await expect(
      socket.send('x'.repeat(6 * 1024 * 1024)),
    ).rejects.toMatchObject({ code: 'timeout' });
    await expect(
      socket.messages[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('applies connection and token resolution deadlines, and serializes outgoing sends', async () => {
    const f = await fixture();
    const client = f.transport({ handshakeTimeoutMs: 80 });
    f.onUpgrade(() => 'stall');
    await expect(client.openExec(execPath, signal())).rejects.toMatchObject({
      code: 'timeout',
    });
    const controller = new AbortController();
    let seen!: () => void;
    const upgraded = new Promise<void>((resolve) => {
      seen = resolve;
    });
    f.onUpgrade(() => {
      seen();
      return 'stall';
    });
    const opening = client.openExec(execPath, controller.signal);
    await upgraded;
    controller.abort();
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' });
    const stalledToken = f.transport({
      handshakeTimeoutMs: 30,
      resolveToken: () => new Promise<string>(() => {}),
    });
    await expect(
      stalledToken.openExec(execPath, signal()),
    ).rejects.toMatchObject({ code: 'timeout' });
    f.onUpgrade(() => 'accept');
    const socket = await client.openExec(execPath, signal());
    const sent = socket.send('first');
    await expect(socket.send('second')).rejects.toMatchObject({
      code: 'invalid',
    });
    await sent;
    await socket.send('second');
    socket.close();
    await expect(socket.send('closed')).rejects.toMatchObject({
      code: 'disconnected',
    });
  });
});
