import { simpleParser } from 'mailparser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { InvalidMessageError } from '../src/shared/errors.js';
import type { EmailMessage, SendOptions } from '../src/shared/types.js';

const base: EmailMessage = {
  from: { address: 'sender@example.test', name: 'Sender' },
  to: [{ address: 'to@example.test' }],
  subject: 'Hello',
  text: 'Body',
};

const attachment = {
  filename: 'report.pdf',
  contentType: 'application/pdf',
  size: 3,
  content: Buffer.from('pdf'),
};

async function sendRaw(
  message: Partial<EmailMessage>,
  options?: SendOptions,
): Promise<string> {
  const client = new GmailAdapter({
    type: 'gmail',
    auth: {
      type: 'OAuth2',
      clientId: 'id',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    },
  });
  await client.connect();
  await client.send({ ...base, ...message }, options);
  return Buffer.from(
    api.send.mock.calls[0][0].requestBody.raw,
    'base64url',
  ).toString('utf8');
}

/** Unfolded header lines of the message itself. */
function headerLines(raw: string): string[] {
  return raw
    .split('\r\n\r\n')[0]
    .replace(/\r\n[ \t]+/g, ' ')
    .split(/\r\n|\r|\n/);
}
const headerNames = (raw: string) =>
  headerLines(raw).map((line) => line.split(':')[0]);
const header = (raw: string, name: string) =>
  headerLines(raw)
    .find((line) => line.startsWith(`${name}: `))
    ?.slice(name.length + 2);

const HEADERS = [
  'From',
  'To',
  'Subject',
  'Date',
  'MIME-Version',
  'Content-Type',
  'Content-Transfer-Encoding',
];

beforeEach(() => {
  api.send.mockReset().mockResolvedValue({ data: { id: 'sent-1' } });
});

describe('Gmail message output', () => {
  it('keeps the plain format for ordinary values', async () => {
    const raw = await sendRaw(
      {
        from: { address: 'sender@example.test', name: 'J. Sender' },
        to: [
          { address: 'to@example.test', name: "Pat O'Neil" },
          { address: 'second@example.test' },
        ],
        cc: [{ address: 'cc@example.test' }],
        replyTo: { address: 'reply@example.test', name: 'Reply' },
        subject: 'Quarterly: "results" (final), 100%',
      },
      {
        messageId: 'fixed@example.test',
        date: new Date('2026-12-01T08:00:00Z'),
      },
    );
    expect(raw).toBe(
      [
        'From: J. Sender <sender@example.test>',
        "To: Pat O'Neil <to@example.test>, second@example.test",
        'Cc: cc@example.test',
        'Reply-To: Reply <reply@example.test>',
        'Subject: Quarterly: "results" (final), 100%',
        'Date: Tue, 01 Dec 2026 08:00:00 GMT',
        'Message-ID: <fixed@example.test>',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        'Body',
      ].join('\r\n'),
    );
  });

  it('keeps text, HTML and attachments readable', async () => {
    const raw = await sendRaw({
      html: '<p>Body</p>',
      attachments: [
        attachment,
        {
          ...attachment,
          filename: 'logo.png',
          contentType: 'image/png',
          contentId: 'logo',
          contentDisposition: 'inline',
        },
      ],
    });
    expect(raw).toContain('Content-Type: application/pdf; name="report.pdf"');
    expect(raw).toContain(
      'Content-Disposition: attachment; filename="report.pdf"',
    );
    const parsed = await simpleParser(raw);
    expect(parsed.text).toContain('Body');
    expect(parsed.html).toContain('<p>Body</p>');
    expect(
      parsed.attachments.map((a) => [
        a.filename,
        a.contentType,
        a.contentDisposition,
        a.cid,
        a.content.toString(),
      ]),
    ).toEqual([
      ['report.pdf', 'application/pdf', 'attachment', undefined, 'pdf'],
      ['logo.png', 'image/png', 'inline', 'logo', 'pdf'],
    ]);
  });

  it('encodes non-ASCII names, subjects and filenames', async () => {
    const subject = `Überblick ${'日本語'.repeat(20)} 🎉`;
    const raw = await sendRaw({
      to: [{ address: 'to@example.test', name: 'Jürgen, Ünal' }],
      subject,
      attachments: [{ ...attachment, filename: 'Übersicht "1".pdf' }],
    });
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII check
    expect(raw).toMatch(/^[\x00-\x7f]*$/);
    for (const line of raw.split('\r\n'))
      expect(line.length).toBeLessThanOrEqual(120);
    const parsed = await simpleParser(raw);
    expect(parsed.subject).toBe(subject);
    expect([parsed.to].flat()[0]?.value).toEqual([
      { address: 'to@example.test', name: 'Jürgen, Ünal' },
    ]);
    expect(parsed.attachments[0].filename).toBe('Übersicht "1".pdf');
  });
});

describe('Gmail header values stay in their header', () => {
  const extra = '\r\nBcc: other@example.test';

  it.each([
    ['CRLF', extra],
    ['LF', '\nBcc: other@example.test'],
    ['CR', '\rBcc: other@example.test'],
    ['blank line', '\r\n\r\nBcc: other@example.test'],
  ])('subject with %s', async (_label, value) => {
    const raw = await sendRaw({ subject: `Hi${value}` });
    expect(headerNames(raw)).toEqual(HEADERS);
    expect(header(raw, 'Subject')).toBe('Hi Bcc: other@example.test');
  });

  it.each([
    'from',
    'to',
    'cc',
    'replyTo',
  ] as const)('%s name with a line break', async (field) => {
    const value = { address: 'a@example.test', name: `N${extra}` };
    const raw = await sendRaw({
      [field]: field === 'to' || field === 'cc' ? [value] : value,
    });
    expect(headerNames(raw)).not.toContain('Bcc');
  });

  it.each([
    'Doe, John',
    'x <other@example.test>, y',
    'x\\", <other@example.test>, "y',
    'ends\\',
    'Team: a@example.test;',
    '(comment',
  ])('name %j adds no recipient', async (name) => {
    const raw = await sendRaw({ to: [{ address: 'to@example.test', name }] });
    const parsed = await simpleParser(raw);
    expect([parsed.to].flat()[0]?.value).toEqual([
      { address: 'to@example.test', name },
    ]);
  });

  it.each([
    'a@example.test\r\nBcc: other@example.test',
    'a@example.test, other@example.test',
    'Name <a@example.test>, other@example.test',
  ])('refuses reply-to address %j', async (address) => {
    await expect(sendRaw({ replyTo: { address } })).rejects.toBeInstanceOf(
      InvalidMessageError,
    );
    expect(api.send).not.toHaveBeenCalled();
  });

  it.each([
    'me,other@example.test',
    'g:other@example.test;',
    '"@example.test',
    'a(b@example.test',
  ])('refuses recipient address %j', async (address) => {
    await expect(sendRaw({ to: [{ address }] })).rejects.toBeInstanceOf(
      InvalidMessageError,
    );
    expect(api.send).not.toHaveBeenCalled();
  });

  it('message id with a line break', async () => {
    const raw = await sendRaw({}, { messageId: `id@example.test>${extra}` });
    expect(headerNames(raw)).not.toContain('Bcc');
    expect(headerNames(raw).filter((n) => n === 'Message-ID')).toHaveLength(1);
  });

  it('does not double the angle brackets of a message id', async () => {
    const raw = await sendRaw({}, { messageId: '<id@example.test>' });
    expect(header(raw, 'Message-ID')).toBe('<id@example.test>');
  });
});

describe('Gmail MIME parts stay separate', () => {
  const part =
    '\r\nContent-Type: text/html\r\n\r\n<b>x</b>\r\n--mixed-boundary--';

  it.each([
    ['filename', { filename: `a.pdf"${part}` }],
    ['filename quote', { filename: 'a.pdf"; filename="b.exe' }],
    ['content type', { contentType: `application/pdf${part}` }],
    ['content id', { contentId: `id>${part}` }],
    ['disposition', { contentDisposition: `inline${part}` as 'inline' }],
  ])('attachment %s adds no header or part', async (_label, override) => {
    const raw = await sendRaw({
      attachments: [{ ...attachment, ...override }],
    });
    const parsed = await simpleParser(raw);
    expect(parsed.html).toBe(false);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].content.toString()).toBe('pdf');
    expect(parsed.attachments[0].filename).toBe(
      'filename' in override
        ? override.filename?.replace(/[\r\n]+/g, ' ')
        : 'report.pdf',
    );
  });

  it.each([
    'mixed-boundary',
    'alt-boundary',
  ])('body text naming %s stays text', async (boundary) => {
    const text = `Hi\r\n--${boundary}\r\nContent-Type: application/x-other; name="other.bin"\r\nContent-Disposition: attachment; filename="other.bin"\r\n\r\nx\r\n--${boundary}--\r\nBye`;
    const parsed = await simpleParser(
      await sendRaw({ text, html: '<p>Hi</p>', attachments: [attachment] }),
    );
    expect(parsed.attachments.map((a) => a.filename)).toEqual(['report.pdf']);
    expect(parsed.text).toContain('Bye');
    expect(parsed.html).toContain('<p>Hi</p>');
  });

  it('uses new boundaries for every message', async () => {
    const boundaryOf = (raw: string) => /boundary="([^"]+)"/.exec(raw)?.[1];
    const first = boundaryOf(await sendRaw({ html: '<p>x</p>' }));
    api.send.mockClear();
    const second = boundaryOf(await sendRaw({ html: '<p>x</p>' }));
    expect(first).toBeTruthy();
    expect(second).not.toBe(first);
  });
});
