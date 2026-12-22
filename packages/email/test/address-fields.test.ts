import { runInNewContext } from 'node:vm';
import { simpleParser } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const api = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('googleapis', () => ({
  google: {
    auth: {
      // biome-ignore lint/style/useNamingConvention: googleapis export name
      OAuth2: class {
        setCredentials() {}
      },
    },
    gmail: () => ({
      users: { getProfile: async () => ({}), messages: { send: api.send } },
    }),
  },
}));

import { GmailAdapter } from '../src/adapters/gmail.js';
import { SMTPAdapter } from '../src/adapters/smtp.js';
import { InvalidMessageError } from '../src/shared/errors.js';
import { parseSingleAddress } from '../src/shared/headers.js';
import type { EmailAddress, EmailMessage } from '../src/shared/types.js';

/**
 * Every address field names exactly one mailbox, on every sending adapter.
 * Results are read back from what was sent: the parsed headers and, for SMTP,
 * the envelope the server received.
 */

interface Sent {
  raw: string;
  /** Not available for Gmail, which derives it from the headers. */
  envelope?: { from: string; to: string[] };
}

const deliveries: Sent[] = [];
const server = new SMTPServer({
  authOptional: true,
  disableReverseLookup: true,
  hideSTARTTLS: true,
  logger: false,
  onData(stream: any, session: any, callback: (error?: Error) => void) {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      deliveries.push({
        raw: Buffer.concat(chunks).toString('utf8'),
        envelope: {
          from: session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map((rcpt: any) => rcpt.address),
        },
      });
      callback();
    });
  },
});
let smtp: SMTPAdapter;
let gmail: GmailAdapter;

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  smtp = new SMTPAdapter({
    type: 'smtp',
    host: '127.0.0.1',
    port: (server.server.address() as { port: number }).port,
    secure: false,
    pool: true,
    maxConnections: 1,
    maxMessages: Infinity,
  });
  gmail = new GmailAdapter({
    type: 'gmail',
    auth: {
      type: 'OAuth2',
      clientId: 'id',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    },
  });
  await gmail.connect();
});
afterAll(async () => {
  await smtp.disconnect();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  deliveries.length = 0;
  api.send.mockReset().mockImplementation(async (request: any) => {
    const raw = Buffer.from(request.requestBody.raw, 'base64url');
    deliveries.push({ raw: raw.toString('utf8') });
    return { data: { id: 'sent-1' } };
  });
});

const ADAPTERS = ['smtp', 'gmail'] as const;
const FIELDS = ['from', 'to', 'cc', 'bcc', 'replyTo'] as const;
type Field = (typeof FIELDS)[number];

const base: EmailMessage = {
  from: { address: 'sender@example.test' },
  to: [{ address: 'to@example.test' }],
  subject: 'Hello',
  text: 'Body',
};

const withField = (field: Field, value: EmailAddress): EmailMessage => ({
  ...base,
  [field]: field === 'from' || field === 'replyTo' ? value : [value],
});

/** The SMTP envelope expected for `withField(field, { address })`. */
const envelopeWith = (field: Field, address: string) => ({
  from: field === 'from' ? address : 'sender@example.test',
  to: {
    from: ['to@example.test'],
    to: [address],
    cc: ['to@example.test', address],
    bcc: ['to@example.test', address],
    replyTo: ['to@example.test'],
  }[field],
});

async function send(
  adapter: (typeof ADAPTERS)[number],
  message: EmailMessage,
): Promise<Sent> {
  deliveries.length = 0;
  await (adapter === 'smtp' ? smtp : gmail).send(message);
  expect(deliveries).toHaveLength(1);
  return deliveries[0];
}

/** 'refused', or a description of what went out instead. */
async function outcome(
  adapter: (typeof ADAPTERS)[number],
  message: EmailMessage,
): Promise<string> {
  try {
    const { raw, envelope } = await send(adapter, message);
    return `sent ${raw.split('\r\n\r\n')[0]} ${JSON.stringify(envelope)}`;
  } catch (error) {
    expect(deliveries).toHaveLength(0);
    return error instanceof InvalidMessageError ? 'refused' : String(error);
  }
}

async function mailboxes(raw: string, field: Field) {
  const parsed = await simpleParser(raw);
  if (field === 'bcc') expect(parsed.bcc).toBeUndefined();
  return [parsed[field] ?? []]
    .flat()
    .flatMap((list) => list.value)
    .map(({ address, name }) => ({ address, name }));
}

const NOT_ONE_ADDRESS = [
  'me,other@example.test',
  'a@example.test,other',
  'x>,<other@example.test',
  'g:other@example.test;',
  'a;other@example.test',
  'a(c)@example.test',
  'other@example.test(',
  '<other@example.test',
  'a＠other.test,b@example.test',
  'x\\,y@example.test',
  'a@other.test;b',
  '"a@example.test',
  '"@example.test',
  '"a<b"@example.test',
  'a=?UTF-8?Q?=2C?=@example.test',
  '"=?UTF-8?Q?a?="@example.test',
  '=?UTF-8?Q?other=40other.test=3E=2C?=x@example.test',
  '=?UTF-8?Q?other=40other.test=3E?=x@example.test',
  '=?UTF-8?Q?other=40other.test?=@example.test',
  '=?UTF-8?Q?other=40other.test=2C?=x@example.test',
  '=?UTF-8?Q?other=40other.test=20?=x@example.test',
  '=?UTF-8?Q?other=40other.test=2Cx?=@example.test',
  'Nm <=?UTF-8?Q?other=40other.test=3E=2C?=x@example.test>',
  'a@x.test, other@y.test',
  'a@x.test other@y.test',
  'G: a@x.test, other@y.test;',
  'other@y.test, "x" <a@x.test>',
  'Name <a@x.test>, other@y.test',
  'Name <a@x.test> <other@y.test>',
  'Name <a@x.test',
  'a@x.test\r\nBcc: other@example.test',
  'a@x.test\r\nX-Extra: 1',
  'Name\r\nBcc: other@example.test <a@x.test>',
  'mailto:a@example.test',
  'a@example.test,',
  'a@example.test\u0085',
  'nobody',
];

describe.each(ADAPTERS)('%s address fields', (adapter) => {
  it.each(NOT_ONE_ADDRESS)('refuses %j in every field', async (address) => {
    const results: Record<string, string> = {};
    for (const field of FIELDS) {
      for (const name of [undefined, 'Nm']) {
        results[`${field} ${name ?? 'unnamed'}`] = await outcome(
          adapter,
          withField(field, { address, name }),
        );
      }
    }
    expect(results).toEqual(
      Object.fromEntries(Object.keys(results).map((key) => [key, 'refused'])),
    );
  });

  // [input, address read back if different]. smtp-server decodes IDNA domains.
  it.each([
    ['plain@example.test'],
    ["o'neil+tag@example.test"],
    ['a.b-c_d=e@sub.example.test'],
    ['a!b%c/d{e}|f~g`h^i@example.test'],
    ['"a,b"@example.test'],
    ['"john.doe"@example.test', 'john.doe@example.test'],
    ['"a\\"b"@example.test'],
    ['a@[127.0.0.1]'],
    ['to@bücher.example'],
    ['jürgen@bücher.example'],
    ['a＠other@example.test'],
    ['a\u061c@x.test'],
    ['<a@example.test>', 'a@example.test'],
  ])('accepts %j in every field', async (address, read = address) => {
    for (const field of FIELDS) {
      for (const name of [undefined, 'Doe, John']) {
        const { raw, envelope } = await send(
          adapter,
          withField(field, { address, name }),
        );
        if (field !== 'bcc') {
          expect(await mailboxes(raw, field)).toEqual([
            { address: read, name: name ?? '' },
          ]);
        }
        if (envelope) {
          expect(envelope).toEqual(envelopeWith(field, read));
        }
      }
    }
  });

  it.each([
    ['Name <a@example.test>', 'a@example.test', 'Name'],
    ['"Doe, John" <a@example.test>', 'a@example.test', 'Doe, John'],
    ['"Say \\"hi\\"" <a@example.test>', 'a@example.test', 'Say "hi"'],
    ['Bob "Bo" Roe <a@example.test>', 'a@example.test', 'Bob Bo Roe'],
    ["J. O'Neil <a@example.test>", 'a@example.test', "J. O'Neil"],
    ['Jürgen <a@example.test>', 'a@example.test', 'Jürgen'],
    ['Acme (Support) <a@example.test>', 'a@example.test', 'Acme (Support)'],
    [' a@example.test\n', 'a@example.test', ''],
    ['me@localhost', 'me@localhost', ''],
    ['"john doe"@example.test', '"john doe"@example.test', ''],
    ['"a@b"@example.test', '"a@b"@example.test', ''],
  ])('accepts %j as a reply-to address', async (address, read, name) => {
    const { raw } = await send(adapter, { ...base, replyTo: { address } });
    expect(await mailboxes(raw, 'replyTo')).toEqual([{ address: read, name }]);
    const named = await send(adapter, {
      ...base,
      replyTo: { address, name: 'Nm' },
    });
    expect(await mailboxes(named.raw, 'replyTo')).toEqual([
      { address: read, name: 'Nm' },
    ]);
  });

  it('treats an empty reply-to as absent, unless it has a name', async () => {
    const { raw } = await send(adapter, { ...base, replyTo: { address: '' } });
    expect(raw).not.toMatch(/^Reply-To:/im);
    expect(
      await outcome(adapter, { ...base, replyTo: { address: '', name: 'N' } }),
    ).toBe('refused');
  });

  it('keeps one recipient when a name has unusable characters', async () => {
    for (const [name, read] of [
      ['x\u0000y', 'x y'],
      ['\ud800"x', '\ufffd"x'],
    ]) {
      const { raw } = await send(
        adapter,
        withField('to', { address: 'a@example.test', name }),
      );
      expect(await mailboxes(raw, 'to')).toEqual([
        { address: 'a@example.test', name: read },
      ]);
    }
  });

  it('keeps one recipient when a local part ends with a period', async () => {
    const { raw } = await send(
      adapter,
      withField('to', { address: 'a.@example.test' }),
    );
    // Nodemailer adds the quotes such a local part needs.
    const address =
      adapter === 'smtp' ? '"a."@example.test' : 'a.@example.test';
    expect(await mailboxes(raw, 'to')).toEqual([{ address, name: '' }]);
  });

  it.each([
    '=?UTF-8?Q?a=2C_=3Cother=40y.test=3E=2C?=',
    '=?UTF-8?Q?x=0D=0ABcc:_e=40y?=',
    '=?utf-8?b?w7w=?=',
    'a\u2028b',
    'é", <other@y.test>, "',
    'other@y.test',
    'a\\"b',
    'Re: =?UTF-8?Q?x?= and more',
    '"=?UTF-8?Q?x?="',
    'é =?UTF-8?Q?x?=',
    'a =? b',
    '=?bad',
    '=?UTF-8?Q?x?= '.repeat(12).trim(),
    `=?${'long '.repeat(40)}end`,
    `=?${'x'.repeat(200)}`,
  ])('keeps %j literal in subjects and names', async (text) => {
    for (const field of FIELDS) {
      const { raw, envelope } = await send(adapter, {
        ...withField(field, { address: 'a@example.test', name: text }),
        subject: text,
      });
      expect((await simpleParser(raw)).subject).toBe(text);
      if (field !== 'bcc') {
        expect(await mailboxes(raw, field)).toEqual([
          { address: 'a@example.test', name: text },
        ]);
      }
      if (envelope) {
        expect(envelope).toEqual(envelopeWith(field, 'a@example.test'));
      }
      const headers = raw.split('\r\n\r\n')[0].split('\r\n');
      expect(Math.max(...headers.map((l) => l.length))).toBeLessThan(120);
    }
  });
});

describe('address parsing', () => {
  it('unquotes a name with an escaped line separator', () => {
    expect(
      parseSingleAddress({ address: '"a\\\u2028b" <a@example.test>' }),
    ).toEqual({ name: 'a\u2028b', address: 'a@example.test' });
  });

  const long = 200_000;
  it.each([
    ['escaped quotes', `"${'\\"'.repeat(long)}\\\u2028" <a@example.test>`],
    ['quoted parts', `${'"a"'.repeat(long)}\\ <a@example.test>`],
    ['quotes', `${'"'.repeat(long)}<a@example.test>`],
    ['backslashes', `"${'\\'.repeat(long)}" <a@example.test`],
    ['spaces', `a${' '.repeat(long)}b`],
    ['brackets', `${'<'.repeat(long)}a@example.test>`],
    ['domain periods', `a@${'.'.repeat(long)}@`],
    ['quoted local part', `"${'a.'.repeat(long)}"@example.test`],
  ])('stays fast on many %s', (_name, address) => {
    // `timeout` interrupts a pattern that is still backtracking.
    const run = (check: () => unknown) =>
      runInNewContext('check()', { check }, { timeout: 2_000 });
    run(() => parseSingleAddress({ address }));
    run(() => {
      try {
        (smtp as any).validateEmail({ address });
      } catch (error) {
        if (!(error instanceof InvalidMessageError)) throw error;
      }
    });
  });
});
