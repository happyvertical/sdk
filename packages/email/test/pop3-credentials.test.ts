import { createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { POP3Adapter } from '../src/adapters/pop3.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startServer() {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.write('+OK ready\r\n');
    let pending = '';
    socket.on('data', (data) => {
      pending += data.toString();
      for (let end = pending.indexOf('\r\n'); end !== -1; ) {
        commands.push(pending.slice(0, end));
        pending = pending.slice(end + 2);
        socket.write('+OK\r\n');
        end = pending.indexOf('\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { commands, port: (server.address() as { port: number }).port };
}

const connect = async (port: number, user: string, pass: string) => {
  const client = new POP3Adapter({
    type: 'pop3',
    host: '127.0.0.1',
    port,
    secure: false,
    auth: { user, pass },
  });
  await client.connect();
};

describe('POP3 credentials', () => {
  it.each([
    ['user', 'user\r\nDELE 1', 'pass'],
    ['password', 'user', 'pass\nDELE 1'],
  ])('refuses a %s with a line break', async (_label, user, pass) => {
    const server = await startServer();
    await expect(connect(server.port, user, pass)).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
    });
    expect(server.commands).toEqual([]);
  });
});
