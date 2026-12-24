import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client/sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDatabase } from './index';
import { libsqlFileUrl } from './shared/sqlite-engine';

vi.mock('@libsql/client/sqlite3', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@libsql/client/sqlite3')>();
  return { ...actual, createClient: vi.fn(actual.createClient) };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const roots: string[] = [];

afterEach(async () => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.mocked(createClient).mockClear();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('local SQLite paths on Windows (#1680)', () => {
  it.each([
    ['C:\\Users\\jo\\app.db', 'file:///C:/Users/jo/app.db'],
    ['C:/Users/jo/app.db', 'file:///C:/Users/jo/app.db'],
    [
      'C:\\Jo Smith\\100% a#b\\app.db',
      'file:///C:/Jo%20Smith/100%25%20a%23b/app.db',
    ],
  ])('turns %s into a file URL LibSQL accepts', (path, url) => {
    expect(libsqlFileUrl(path, 'win32')).toBe(url);
  });

  it.each([
    '\\\\localhost\\share\\app.db',
    '\\\\server\\share\\app.db',
    '\\\\?\\C:\\data\\app.db',
  ])('refuses %s instead of opening another file', (path) => {
    expect(() => libsqlFileUrl(path, 'win32')).toThrow(
      'network and device paths are not supported',
    );
  });

  it('gives LibSQL that URL when a database opens by path', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    // Stop at the driver: this machine may not have a C: drive.
    vi.mocked(createClient).mockImplementationOnce(({ url }) => {
      throw new Error(`stopped before opening ${url}`);
    });
    await expect(
      getDatabase({
        type: 'sqlite',
        url: 'C:\\Users\\jo\\app.db',
        cache: false,
      }),
    ).rejects.toThrow('stopped before opening file:///C:/Users/jo/app.db');
  });
});

describe('local SQLite paths on this machine', () => {
  it('keeps the URL form used on macOS and Linux', () => {
    expect(libsqlFileUrl('/data/a b.db', 'linux')).toBe('file:///data/a b.db');
    expect(libsqlFileUrl('/data/a b.db', 'darwin')).toBe('file:///data/a b.db');
  });

  // On Windows this opens a real `C:\...` path through LibSQL.
  it('writes to exactly the file named and reads it back', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'sdk path '));
    roots.push(root);
    const url = join(root, 'app.db');
    const first = await getDatabase({ type: 'sqlite', url, cache: false });
    await first.query('CREATE TABLE t (v TEXT)');
    await first.query("INSERT INTO t VALUES ('kept')");
    await first.close?.();
    expect(await readdir(root)).toContain('app.db');

    const second = await getDatabase({ type: 'sqlite', url, cache: false });
    expect((await second.query('SELECT v FROM t')).rows).toEqual([
      { v: 'kept' },
    ]);
    await second.close?.();
  });
});
