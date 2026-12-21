import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createFileNomadSandboxJournal,
  type NomadSandboxRecord,
} from './index.js';

const record: NomadSandboxRecord = {
  state: 'dispatching',
  request: {
    scopeId: 'scope',
    idempotencyKey: 'attempt',
    imageRef: 'runner',
    workspaceRef: 'workspace',
  },
  profile: {
    namespace: 'nomad',
    parentJobId: 'parent',
    taskGroup: 'group',
    task: 'task',
    workspaceRoot: '/workspace',
    helperExecutable: '/bin/helper',
  },
};
const id = '../attempt';
const key = createHash('sha256').update(id).digest('hex');

let root: string;
let directory: string;
let recordPath: string;
let lockPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'nomad-journal-'));
  directory = join(root, 'records');
  await mkdir(directory, { mode: 0o700 });
  recordPath = join(directory, `${key}.json`);
  lockPath = join(directory, `${key}.lock`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('commits saves before callback completion and reads them after a rejected action', async () => {
  const journal = createFileNomadSandboxJournal(directory);
  const first = journal.withLock(id, async (previous, save) => {
    expect(previous).toBeUndefined();
    await save(record);
    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual(record);
    expect((await lstat(recordPath)).mode & 0o077).toBe(0);
    throw new Error('lost dispatch response');
  });
  const failed = expect(first).rejects.toThrow('lost dispatch response');
  const stopped: NomadSandboxRecord = { ...record, state: 'stopped' };
  const second = journal.withLock(id, async (previous, save) => {
    expect(previous).toEqual(record);
    await save(stopped);
  });
  await failed;
  await second;
  await expect(
    createFileNomadSandboxJournal(directory).withLock(
      id,
      async (saved) => saved,
    ),
  ).resolves.toEqual(stopped);
});

it('reads the legacy Work record and excludes another instance for the duration of the callback', async () => {
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
  const first = createFileNomadSandboxJournal(directory);
  const second = createFileNomadSandboxJournal(directory);
  const refused = vi.fn(async () => {});
  await first.withLock(id, async (previous) => {
    expect(previous).toEqual(record);
    await expect(second.withLock(id, refused)).rejects.toMatchObject({
      code: 'uncertain',
    });
    expect(refused).not.toHaveBeenCalled();
    await expect(
      second.withLock('other', async (saved) => saved),
    ).resolves.toBeUndefined();
  });
  await expect(second.withLock(id, async (saved) => saved)).resolves.toEqual(
    record,
  );
});

it('keeps retained locks for reconciliation and never invokes the action', async () => {
  await mkdir(lockPath, { mode: 0o700 });
  const action = vi.fn(async () => {});
  const journal = createFileNomadSandboxJournal(directory);
  await expect(journal.withLock(id, action)).rejects.toMatchObject({
    code: 'uncertain',
  });
  expect(action).not.toHaveBeenCalled();
  expect((await lstat(lockPath)).isDirectory()).toBe(true);
});

it('retains the lock after an uncertain save and removes its temporary file', async () => {
  const journal = createFileNomadSandboxJournal(directory);
  await expect(
    journal.withLock(id, async (_previous, save) => {
      await mkdir(recordPath, { mode: 0o700 });
      await save(record);
    }),
  ).rejects.toMatchObject({ code: 'uncertain' });
  expect((await readdir(directory)).sort()).toEqual([
    `${key}.json`,
    `${key}.lock`,
  ]);
  const action = vi.fn(async () => {});
  await expect(journal.withLock(id, action)).rejects.toMatchObject({
    code: 'uncertain',
  });
  expect(action).not.toHaveBeenCalled();
});

it('returns a sanitized uncertain error and preserves the record when releasing the lock fails', async () => {
  const journal = createFileNomadSandboxJournal(directory);
  const result = journal.withLock(id, async (_previous, save) => {
    await save(record);
    // Impede rmdir on the actual filesystem without disturbing the saved record.
    await mkdir(join(lockPath, 'release-fault'), { mode: 0o700 });
  });
  await expect(result).rejects.toMatchObject({
    name: 'SandboxError',
    message: 'Sandbox uncertain',
    code: 'uncertain',
  });
  await expect(result).rejects.not.toHaveProperty('path');
  expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual(record);

  const action = vi.fn(async () => {});
  await expect(journal.withLock(id, action)).rejects.toMatchObject({
    code: 'uncertain',
  });
  expect(action).not.toHaveBeenCalled();
});

it('drains pending writes before unlocking and fences an escaped save callback', async () => {
  const journal = createFileNomadSandboxJournal(directory);
  const escapedSave = await journal.withLock(id, async (_previous, save) => {
    void save(record);
    return save;
  });
  await expect(
    escapedSave({ ...record, state: 'stopped' }),
  ).rejects.toMatchObject({
    code: 'invalid',
  });
  await expect(journal.withLock(id, async (saved) => saved)).resolves.toEqual(
    record,
  );
});

it('refuses noncanonical and public custody directories', async () => {
  expect(() => createFileNomadSandboxJournal('relative')).toThrow();
  const alias = join(root, 'alias');
  await symlink(directory, alias, 'dir');
  const action = vi.fn(async () => {});
  await expect(
    createFileNomadSandboxJournal(alias).withLock(id, action),
  ).rejects.toMatchObject({ code: 'denied' });
  await chmod(directory, 0o755);
  await expect(
    createFileNomadSandboxJournal(directory).withLock(id, action),
  ).rejects.toMatchObject({ code: 'denied' });
  expect(action).not.toHaveBeenCalled();
});

it.each([
  'symlink',
  'hardlink',
  'directory',
  'public',
  'oversize',
  'null',
  'partial',
])('fails closed for a %s record', async (hazard) => {
  const other = join(root, 'other');
  if (hazard === 'symlink' || hazard === 'hardlink') {
    await writeFile(other, JSON.stringify(record), { mode: 0o600 });
    if (hazard === 'symlink') await symlink(other, recordPath);
    else await link(other, recordPath);
  } else if (hazard === 'directory') {
    await mkdir(recordPath, { mode: 0o700 });
  } else {
    const contents = {
      public: JSON.stringify(record),
      oversize: ' '.repeat(64 * 1024 + 1),
      null: 'null',
      partial: '{"state":"dispatching"}',
    }[hazard];
    if (contents === undefined) throw new Error('unknown record hazard');
    await writeFile(recordPath, contents, {
      mode: hazard === 'public' ? 0o644 : 0o600,
    });
  }
  const action = vi.fn(async () => {});
  await expect(
    createFileNomadSandboxJournal(directory).withLock(id, action),
  ).rejects.toMatchObject({
    code: hazard === 'null' || hazard === 'partial' ? 'protocol' : 'denied',
  });
  expect(action).not.toHaveBeenCalled();
});
