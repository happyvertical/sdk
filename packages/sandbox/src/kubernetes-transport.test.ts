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
import { createKubernetesTransport } from './kubernetes-transport.js';

const token = 'k8s-fixture-bearer-token';
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});
const signal = () => new AbortController().signal;

function fixtureTls() {
  const directory = mkdtempSync(join(tmpdir(), 'sandbox-k8s-tls-'));
  const key = join(directory, 'fixture-key.pem');
  const cert = join(directory, 'fixture-cert.pem');
  const config = join(directory, 'fixture.cnf');
  try {
    writeFileSync(
      config,
      '[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=Kubernetes loopback test only\n[extensions]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nsubjectAltName=IP:127.0.0.1\n',
    );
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
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function createFixtureServer(
  tls?: { key: Buffer; cert: Buffer },
  negotiatedProtocol: string = 'v5.channel.k8s.io',
) {
  const calls: { method?: string; path?: string; auth?: string }[] = [];
  const wsServer = new WebSocketServer({
    noServer: true,
    handleProtocols: () => negotiatedProtocol,
  });
  const server = tls ? createSecureServer(tls) : createServer();
  let onHttp = (_req: IncomingMessage, res: ServerResponse, _body: string) => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  };
  let onWs = (_ws: WebSocket) => {};

  server.on('request', (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls.push({
        method: req.method,
        path: req.url,
        auth: req.headers.authorization,
      });
      onHttp(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.url?.includes('redirect=true')) {
      socket.write(
        'HTTP/1.1 302 Found\r\nLocation: https://evil.invalid\r\n\r\n',
      );
      socket.destroy();
      return;
    }
    wsServer.handleUpgrade(req, socket, head, (ws) => {
      calls.push({
        method: 'UPGRADE',
        path: req.url,
        auth: req.headers.authorization,
      });
      onWs(ws);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  disposers.push(
    () =>
      new Promise<void>((resolve) => {
        wsServer.close();
        server.close(() => resolve());
      }),
  );

  return {
    baseUrl: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    calls,
    setHttp(
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        body: string,
      ) => void,
    ) {
      onHttp = handler;
    },
    setWs(handler: (ws: WebSocket) => void) {
      onWs = handler;
    },
  };
}

describe('createKubernetesTransport', () => {
  it('authenticates Pod HTTP requests and binary v5.channel.k8s.io exec over TLS with private CA', async () => {
    const tls = fixtureTls();
    const srv = await createFixtureServer(tls);
    srv.setHttp((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ kind: 'Pod', metadata: { name: 'hv-sbx-1' } }));
    });
    srv.setWs((ws) => {
      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.from(data as Buffer);
        if (buf[0] === 0) {
          // Echo back on stdout channel 1
          ws.send(Buffer.concat([Buffer.from([1]), buf.subarray(1)]), {
            binary: true,
          });
        } else if (buf[0] === 255 && buf[1] === 0) {
          ws.send(
            Buffer.concat([
              Buffer.from([3]),
              Buffer.from(JSON.stringify({ status: 'Success' })),
            ]),
            { binary: true },
          );
          ws.close();
        }
      });
    });

    const transport = createKubernetesTransport({
      baseUrl: srv.baseUrl,
      ca: tls.cert,
      resolveToken: () => token,
    });

    const res = await transport.request(
      'GET',
      '/api/v1/namespaces/sandbox-ns/pods/hv-sbx-1',
      signal(),
    );
    expect(res.status).toBe(200);
    expect(srv.calls[0].auth).toBe(`Bearer ${token}`);

    const socket = await transport.openExec(
      '/api/v1/namespaces/sandbox-ns/pods/hv-sbx-1/exec?container=sandbox&stdin=true&stdout=true&stderr=true&tty=false&command=echo',
      signal(),
    );
    expect(socket.protocol).toBe('v5.channel.k8s.io');
    await socket.send(Buffer.concat([Buffer.from([0]), Buffer.from('ping')]));
    await socket.send(new Uint8Array([255, 0]));
    const frames: Uint8Array[] = [];
    for await (const frame of socket.messages) {
      frames.push(frame);
    }
    expect(frames[0][0]).toBe(1);
    expect(Buffer.from(frames[0].subarray(1)).toString()).toBe('ping');
    expect(frames[1][0]).toBe(3);
  });

  it('denies unapproved paths, insecure non-loopback origins, unbounded logs, redirects, and text WS frames', async () => {
    expect(() =>
      createKubernetesTransport({
        baseUrl: 'http://10.0.0.1:8080',
        allowInsecureLoopback: true,
        resolveToken: () => token,
      }),
    ).toThrow();

    const srv = await createFixtureServer();
    const transport = createKubernetesTransport({
      baseUrl: srv.baseUrl,
      allowInsecureLoopback: true,
      maxLogBytes: 1024,
      resolveToken: () => token,
    });

    await expect(
      transport.request('GET', '/api/v1/secrets', signal()),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(
      transport.request(
        'GET',
        '/api/v1/namespaces/ns/pods/p1/log?container=c&limitBytes=999999',
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'denied' });

    srv.setHttp((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'https://attacker.invalid');
      res.end();
    });
    await expect(
      transport.request('GET', '/api/v1/namespaces/ns/pods/p1', signal()),
    ).rejects.toMatchObject({ code: 'denied' });

    srv.setWs((ws) => {
      ws.send('unexpected-text-frame');
    });
    const sock = await transport.openExec(
      '/api/v1/namespaces/ns/pods/p1/exec?container=c&stdin=true&stdout=true&stderr=true&tty=false&command=sh',
      signal(),
    );
    await expect(
      (async () => {
        for await (const _ of sock.messages) {
          /* consume */
        }
      })(),
    ).rejects.toMatchObject({ code: 'protocol' });

    const v4Srv = await createFixtureServer(undefined, 'v4.channel.k8s.io');
    const v4Transport = createKubernetesTransport({
      baseUrl: v4Srv.baseUrl,
      allowInsecureLoopback: true,
      resolveToken: () => token,
    });
    await expect(
      v4Transport.openExec(
        '/api/v1/namespaces/ns/pods/p1/exec?container=c&stdin=true&stdout=true&stderr=true&tty=false&command=sh',
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'protocol' });
  });
});
