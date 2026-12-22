import { createServer, type Server, type Socket } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { afterEach, describe, expect, it } from 'vitest';
import { SMTPAdapter } from '../src/adapters/smtp.js';
import {
  AuthenticationError,
  ConnectionError,
  EmailError,
  InvalidMessageError,
} from '../src/shared/errors.js';
import type { EmailMessage, SMTPOptions } from '../src/shared/types.js';

/**
 * End-to-end SMTP behaviour against an in-process server. These pin what the
 * adapter relies on from Nodemailer so a dependency upgrade cannot change it
 * silently.
 */

interface Delivery {
  from: string;
  to: string[];
  secure: boolean;
  user: unknown;
  raw: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startServer(options: Record<string, any> = {}) {
  const deliveries: Delivery[] = [];
  let connections = 0;
  const server = new SMTPServer({
    authOptional: true,
    disableReverseLookup: true,
    logger: false,
    onConnect(_session: any, callback: (error?: Error) => void) {
      connections += 1;
      callback();
    },
    onData(stream: any, session: any, callback: (error?: Error) => void) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        deliveries.push({
          from: session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map(
            (rcpt: { address: string }) => rcpt.address,
          ),
          secure: session.secure,
          user: session.user,
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        callback();
      });
    },
    ...options,
  });
  server.on('error', () => {
    // Refused handshakes are expected in the TLS tests.
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.server.address() as { port: number };
  return { deliveries, port, connectionCount: () => connections };
}

function createClient(options: Partial<SMTPOptions>) {
  const client = new SMTPAdapter({
    type: 'smtp',
    host: '127.0.0.1',
    port: 0,
    secure: false,
    connectionTimeout: 2_000,
    greetingTimeout: 2_000,
    socketTimeout: 2_000,
    ...options,
  });
  cleanups.push(() => client.disconnect());
  return client;
}

const plaintext = { hideSTARTTLS: true, allowInsecureAuth: true };

const message: EmailMessage = {
  from: { address: 'sender@example.test', name: 'Sender' },
  to: [{ address: 'to@example.test' }],
  subject: 'Hello',
  text: 'Body',
};

function header(raw: string, name: string): string | undefined {
  const unfolded = raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
  return unfolded
    .split('\r\n')
    .find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    ?.slice(name.length + 1)
    .trim();
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected a rejection');
    },
    (error) => error,
  );
}

describe('SMTP delivery', () => {
  it('delivers headers, bodies, attachments and every recipient', async () => {
    const server = await startServer(plaintext);
    const client = createClient({ port: server.port });
    const result = await client.send({
      ...message,
      cc: [{ address: 'cc@example.test', name: 'Copy' }],
      bcc: [{ address: 'bcc@example.test' }],
      replyTo: { address: 'reply@example.test' },
      messageId: '<fixed@example.test>',
      inReplyTo: '<parent@example.test>',
      references: ['<root@example.test>', '<parent@example.test>'],
      html: '<p>Body <img src="cid:logo"></p>',
      headers: { 'X-Custom': 'yes' },
      attachments: [
        {
          filename: 'logo one.png',
          contentType: 'image/png',
          size: 3,
          content: Buffer.from('png'),
          contentId: 'logo',
          contentDisposition: 'inline',
        },
      ],
    });

    const recipients = [
      'to@example.test',
      'cc@example.test',
      'bcc@example.test',
    ];
    expect(result).toMatchObject({
      messageId: '<fixed@example.test>',
      accepted: recipients,
      rejected: [],
    });
    expect(result.response).toMatch(/^250 /);

    const [{ raw, ...envelope }] = server.deliveries;
    expect(envelope).toMatchObject({
      from: 'sender@example.test',
      to: recipients,
    });
    expect(header(raw, 'From')).toBe('Sender <sender@example.test>');
    expect(header(raw, 'Cc')).toBe('Copy <cc@example.test>');
    expect(header(raw, 'Bcc')).toBeUndefined();
    expect(header(raw, 'Reply-To')).toBe('reply@example.test');
    expect(header(raw, 'Message-ID')).toBe('<fixed@example.test>');
    expect(header(raw, 'In-Reply-To')).toBe('<parent@example.test>');
    expect(header(raw, 'References')).toBe(
      '<root@example.test> <parent@example.test>',
    );
    expect(header(raw, 'X-Custom')).toBe('yes');
    expect(raw).toContain('Content-ID: <logo>');
    expect(raw).toContain('filename="logo one.png"');
    expect(raw).toContain(Buffer.from('png').toString('base64'));
  });

  it('reuses pooled connections', async () => {
    const server = await startServer(plaintext);
    const client = createClient({
      port: server.port,
      pool: true,
      maxConnections: 1,
    });
    for (let index = 0; index < 3; index += 1) await client.send(message);
    expect(server.deliveries).toHaveLength(3);
    expect(server.connectionCount()).toBe(1);
  });
});

describe('SMTP address formatting', () => {
  it.each([
    ['plain name', 'Plain Name', 'Plain Name <to@example.test>'],
    ['comma', 'Doe, John', '"Doe, John" <to@example.test>'],
    ['quotes', 'Say "hi"', '"Say \\"hi\\"" <to@example.test>'],
    ['a backslash', 'back\\slash', '"back\\\\slash" <to@example.test>'],
    ['a trailing backslash', 'ends\\', '"ends\\\\" <to@example.test>'],
    [
      'escaped quotes',
      'x\\", <y@other.test>, "z',
      '"x\\\\\\", <y@other.test>, \\"z" <to@example.test>',
    ],
    [
      'address syntax',
      'Ops (team); <x@other.test>',
      '"Ops (team); <x@other.test>" <to@example.test>',
    ],
    ['non-ASCII', 'Jürgen', '=?UTF-8?Q?J=C3=BCrgen?= <to@example.test>'],
    [
      'line breaks',
      'a\r\nBcc: x@other.test',
      '"a Bcc: x@other.test" <to@example.test>',
    ],
  ])('keeps one recipient for a display name with %s', async (_label, name, expected) => {
    const server = await startServer(plaintext);
    const client = createClient({ port: server.port });
    await client.send({
      ...message,
      to: [{ address: 'to@example.test', name }],
    });
    expect(server.deliveries[0].to).toEqual(['to@example.test']);
    expect(header(server.deliveries[0].raw, 'To')).toBe(expected);
  });

  it.each([
    ['to', 'a,b@example.test'],
    ['cc', 'Team:b@example.test;'],
    ['bcc', '<b@example.test'],
    ['replyTo', 'a@example.test, b@example.test'],
    ['replyTo', 'a@example.test\r\nX-Extra: 1'],
  ])('refuses before connecting when %s is %j', async (field, address) => {
    const server = await startServer(plaintext);
    const client = createClient({ port: server.port });
    expect(
      await rejection(
        client.send({
          ...message,
          [field]: field === 'replyTo' ? { address } : [{ address }],
        }),
      ),
    ).toBeInstanceOf(InvalidMessageError);
    expect(server.connectionCount()).toBe(0);
  });

  it('keeps every value inside its own header', async () => {
    const server = await startServer(plaintext);
    const client = createClient({ port: server.port });
    const extra = '\r\nX-Extra: 1';
    await client.send(
      {
        ...message,
        from: { address: 'sender@example.test', name: `S${extra}` },
        replyTo: { address: 'reply@example.test', name: `R${extra}` },
        subject: `Hello${extra}`,
        inReplyTo: `<a@example.test>${extra}`,
        references: [`<a@example.test>${extra}`],
        messageId: `<id@example.test>${extra}`,
        headers: { 'X-Custom': `a${extra}`, [`X-Name${extra}`]: 'b' },
        attachments: [
          {
            filename: `a.txt"${extra}`,
            contentType: `text/plain${extra}`,
            contentId: `cid${extra}`,
            size: 1,
            content: Buffer.from('x'),
          },
        ],
      },
      { priority: 'high' },
    );
    expect(server.deliveries[0].to).toEqual(['to@example.test']);
    expect(server.deliveries[0].raw).not.toMatch(/^X-Extra:/im);
  });

  it('encodes internationalized domains', async () => {
    const server = await startServer(plaintext);
    const client = createClient({ port: server.port });
    const result = await client.send({
      ...message,
      to: [{ address: 'to@bücher.example' }],
    });
    expect(result.accepted).toEqual(['to@xn--bcher-kva.example']);
  });
});

describe('SMTP TLS', () => {
  it('upgrades with STARTTLS before sending when requireTLS is set', async () => {
    const server = await startServer();
    const client = createClient({
      port: server.port,
      requireTLS: true,
      tls: { rejectUnauthorized: false },
    });
    await client.send(message);
    expect(server.deliveries[0].secure).toBe(true);
  });

  it('sends nothing when requireTLS is set and STARTTLS is not offered', async () => {
    const server = await startServer({
      ...plaintext,
      disabledCommands: ['STARTTLS'],
    });
    const client = createClient({ port: server.port, requireTLS: true });
    expect(await rejection(client.send(message))).toBeInstanceOf(EmailError);
    expect(server.deliveries).toHaveLength(0);
  });

  it.each([
    false,
    true,
  ])('rejects an untrusted certificate by default when secure=%s', async (secure) => {
    const server = await startServer({ secure });
    const client = createClient({ port: server.port, secure });
    const error = await rejection(client.send(message));
    expect(error).toBeInstanceOf(EmailError);
    expect((error as EmailError).message).toMatch(/certificate/i);
    expect(server.deliveries).toHaveLength(0);
  });
});

describe('SMTP authentication', () => {
  const onAuth = (auth: any, _session: any, callback: any) => {
    if (auth.method === 'XOAUTH2') {
      callback(null, { user: `${auth.username}:${auth.accessToken}` });
    } else if (auth.password === 'right') {
      callback(null, { user: auth.username });
    } else {
      callback(new Error('Invalid username or password'));
    }
  };

  it('authenticates with a password', async () => {
    const server = await startServer({ ...plaintext, onAuth });
    const client = createClient({
      port: server.port,
      auth: { user: 'user', pass: 'right' },
    });
    await client.send(message);
    expect(server.deliveries[0].user).toBe('user');
  });

  it('authenticates with an OAuth2 access token', async () => {
    const server = await startServer({
      ...plaintext,
      authMethods: ['XOAUTH2'],
      onAuth,
    });
    const client = createClient({
      port: server.port,
      auth: {
        type: 'OAuth2',
        user: 'user@example.test',
        clientId: 'test-client',
        clientSecret: 'test-secret',
        refreshToken: 'test-refresh',
        accessToken: 'test-access',
      },
    });
    await client.connect();
    await client.send(message);
    expect(server.deliveries[0].user).toBe('user@example.test:test-access');
    expect((await client.getCapabilities()).oauth).toBe(true);
  });

  it.each([
    'connect',
    'send',
  ] as const)('maps a refused login to AuthenticationError on %s', async (operation) => {
    const server = await startServer({ ...plaintext, onAuth });
    const client = createClient({
      port: server.port,
      auth: { user: 'user', pass: 'wrong' },
    });
    const error = await rejection(
      operation === 'connect' ? client.connect() : client.send(message),
    );
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error).toMatchObject({
      code: 'AUTHENTICATION_ERROR',
      provider: 'smtp',
      cause: { code: 'EAUTH', responseCode: 535 },
    });
    expect(client.isConnected()).toBe(false);
  });
});

describe('SMTP error mapping', () => {
  it('maps a refused connection to ConnectionError', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as { port: number };
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const error = await rejection(createClient({ port }).connect());
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ code: 'CONNECTION_ERROR' });
  });

  it('fails with a mapped error when the server never greets', async () => {
    const sockets = new Set<Socket>();
    const silent: Server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) =>
      silent.listen(0, '127.0.0.1', resolve),
    );
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    });
    const { port } = silent.address() as { port: number };
    const error = await rejection(
      createClient({ port, greetingTimeout: 150 }).connect(),
    );
    expect(error).toMatchObject({
      code: 'SMTP_ERROR',
      message: 'Greeting never received',
      cause: { code: 'ETIMEDOUT' },
    });
  });

  const onRcptTo = (address: any, _session: any, callback: any) =>
    callback(
      address.address.startsWith('bad')
        ? Object.assign(new Error('No such user'), { responseCode: 550 })
        : undefined,
    );

  it('reports partially rejected recipients in the result', async () => {
    const server = await startServer({ ...plaintext, onRcptTo });
    const client = createClient({ port: server.port });
    const result = await client.send({
      ...message,
      to: [{ address: 'to@example.test' }, { address: 'bad@example.test' }],
    });
    expect(result.accepted).toEqual(['to@example.test']);
    expect(result.rejected).toEqual(['bad@example.test']);
  });

  it('maps a send with every recipient rejected', async () => {
    const server = await startServer({ ...plaintext, onRcptTo });
    const client = createClient({ port: server.port });
    const error = await rejection(
      client.send({ ...message, to: [{ address: 'bad@example.test' }] }),
    );
    expect(error).toBeInstanceOf(EmailError);
    expect(error).toMatchObject({
      code: 'SMTP_ERROR',
      cause: {
        code: 'EENVELOPE',
        responseCode: 550,
        rejected: ['bad@example.test'],
      },
    });
    expect(server.deliveries).toHaveLength(0);
  });
});
