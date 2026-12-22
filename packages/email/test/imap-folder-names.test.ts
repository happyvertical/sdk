import { beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async search() {
      return [1];
    }
    async mailboxOpen(...args: unknown[]) {
      transport.calls.push(['open', ...args]);
      return { exists: 0, uidValidity: 1n, uidNext: 1 };
    }
    async mailboxCreate(...args: unknown[]) {
      transport.calls.push(['create', ...args]);
    }
    async mailboxDelete(...args: unknown[]) {
      transport.calls.push(['delete', ...args]);
    }
    async messageMove(...args: unknown[]) {
      transport.calls.push(['move', ...args]);
    }
    async messageCopy(...args: unknown[]) {
      transport.calls.push(['copy', ...args]);
    }
  },
}));

import { IMAPAdapter } from '../src/adapters/imap.js';

async function connect() {
  const client = new IMAPAdapter({
    type: 'imap',
    host: 'imap.example.test',
    port: 993,
    auth: { user: 'user', pass: 'pass' },
  });
  await client.connect();
  return client;
}

const operations = {
  select: (client: IMAPAdapter, name: string) => client.selectFolder(name),
  create: (client: IMAPAdapter, name: string) => client.createFolder(name),
  delete: (client: IMAPAdapter, name: string) => client.deleteFolder(name),
  move: (client: IMAPAdapter, name: string) => client.move('<1@x>', name),
  copy: (client: IMAPAdapter, name: string) => client.copy('<1@x>', name),
};

beforeEach(() => {
  transport.calls.length = 0;
});

describe.each(
  Object.entries(operations),
)('IMAP folder name on %s', (_name, run) => {
  it('refuses control characters', async () => {
    await expect(run(await connect(), 'a\r\nb')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(transport.calls).toEqual([]);
  });

  it('passes other names unchanged', async () => {
    const name = 'Reports/2026 "Ünal" \\ x';
    await run(await connect(), name);
    expect(transport.calls.flat()).toContain(name);
  });
});
