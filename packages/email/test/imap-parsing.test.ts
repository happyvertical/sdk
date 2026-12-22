import { beforeEach, describe, expect, it, vi } from 'vitest';

const mailbox = vi.hoisted(() => ({ source: '' }));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async logout() {}
    async mailboxOpen() {
      return { exists: 1, uidValidity: 1n, uidNext: 2 };
    }
    async search() {
      return [1];
    }
    async *fetch() {
      yield {
        uid: 1,
        flags: new Set(['\\Seen']),
        source: Buffer.from(mailbox.source.replace(/\r?\n/g, '\r\n')),
      };
    }
  },
}));

import { IMAPAdapter } from '../src/adapters/imap.js';

async function parse(source: string) {
  mailbox.source = source;
  const client = new IMAPAdapter({
    type: 'imap',
    host: 'imap.example.test',
    port: 993,
    auth: { user: 'user', pass: 'pass' },
  });
  await client.connect();
  const [message] = await client.fetch();
  return message;
}

const parseTo = async (value: string) =>
  (await parse(`From: s@example.test\nTo: ${value}\n\nx`)).to;

beforeEach(() => {
  mailbox.source = '';
});

describe('inbound address parsing', () => {
  it.each([
    [
      'bare address',
      'a@example.test',
      [{ address: 'a@example.test', name: '' }],
    ],
    [
      'quoted name with a comma',
      '"Doe, John" <a@example.test>, b@example.test',
      [
        { address: 'a@example.test', name: 'Doe, John' },
        { address: 'b@example.test', name: '' },
      ],
    ],
    [
      'quoted name holding an address',
      '"b@other.test" <a@example.test>',
      [{ address: 'a@example.test', name: 'b@other.test' }],
    ],
    [
      'encoded name',
      '=?utf-8?Q?J=C3=BCrgen?= <a@example.test>',
      [{ address: 'a@example.test', name: 'Jürgen' }],
    ],
    [
      'comment name',
      'a@example.test (John)',
      [{ address: 'a@example.test', name: 'John' }],
    ],
    [
      'IDN domain',
      'a@xn--bcher-kva.example',
      [{ address: 'a@bücher.example', name: '' }],
    ],
    // A group is reported by name only; its members are not expanded.
    [
      'group',
      'Team: a@example.test, "B, C" <b@example.test>;, c@example.test',
      [
        { address: '', name: 'Team' },
        { address: 'c@example.test', name: '' },
      ],
    ],
    [
      'empty group',
      'undisclosed-recipients:;',
      [{ address: '', name: 'undisclosed-recipients' }],
    ],
  ])('reads a %s', async (_label, value, expected) => {
    expect(await parseTo(value)).toEqual(expected);
  });
});

describe('inbound message parsing', () => {
  it('reads headers, bodies and attachments of a multipart message', async () => {
    const message = await parse(`From: "Sender, S" <s@example.test>
To: a@example.test
Reply-To: r@example.test
Subject: =?utf-8?Q?=C3=A9t=C3=A9?=
Message-ID: <1@example.test>
In-Reply-To: <0@example.test>
References: <r@example.test> <0@example.test>
Date: Tue, 1 Dec 2026 10:00:00 +0200
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary=B

--B
Content-Type: multipart/alternative; boundary=C

--C
Content-Type: text/plain; charset=iso-8859-1
Content-Transfer-Encoding: quoted-printable

=E9t=E9
--C
Content-Type: text/html; charset=utf-8

<p>Hi</p>
--C--
--B
Content-Type: application/pdf
Content-ID: <doc>
Content-Disposition: attachment; filename*=utf-8''%C3%A9.pdf
Content-Transfer-Encoding: base64

cGRm
--B--
`);
    expect(message).toMatchObject({
      id: '1',
      from: { address: 's@example.test', name: 'Sender, S' },
      replyTo: { address: 'r@example.test' },
      subject: 'été',
      messageId: '<1@example.test>',
      inReplyTo: '<0@example.test>',
      references: ['<r@example.test>', '<0@example.test>'],
      date: new Date('2026-12-01T08:00:00Z'),
      text: 'été',
      html: '<p>Hi</p>',
      flags: ['\\Seen'],
      attachments: [
        {
          filename: 'é.pdf',
          contentType: 'application/pdf',
          contentId: '<doc>',
          contentDisposition: 'attachment',
          size: 3,
          content: Buffer.from('pdf'),
        },
      ],
    });
  });

  it('derives text from an HTML-only message', async () => {
    const message = await parse(`From: s@example.test
Content-Type: text/html; charset=utf-8

<p>Hi <a href="http://example.test">link</a></p>`);
    expect(message.text).toBe('Hi link [http://example.test]');
  });
});
