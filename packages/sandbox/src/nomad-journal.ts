import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  type FileHandle,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { NomadSandboxJournal, NomadSandboxRecord } from './nomad-types.js';
import { SandboxError } from './types.js';

const maxRecordBytes = 64 * 1024;

type JournalAction<T> = (
  record: NomadSandboxRecord | undefined,
  save: (record: NomadSandboxRecord) => Promise<void>,
) => Promise<T>;

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

function decodeRecord(contents: Buffer): NomadSandboxRecord {
  try {
    const value: unknown = JSON.parse(contents.toString('utf8'));
    const record = object(value);
    const request = object(record?.request);
    const profile = object(record?.profile);
    if (
      record &&
      request &&
      profile &&
      (record.state === 'dispatching' ||
        record.state === 'active' ||
        record.state === 'stopping' ||
        record.state === 'stopped') &&
      ['scopeId', 'idempotencyKey', 'imageRef', 'workspaceRef'].every(
        (key) => typeof request[key] === 'string' && request[key].length > 0,
      ) &&
      [
        'namespace',
        'parentJobId',
        'taskGroup',
        'task',
        'workspaceRoot',
        'helperExecutable',
      ].every(
        (key) => typeof profile[key] === 'string' && profile[key].length > 0,
      ) &&
      (request.credentialRef === undefined ||
        typeof request.credentialRef === 'string') &&
      (request.timeoutMs === undefined ||
        Number.isSafeInteger(request.timeoutMs)) &&
      (record.dispatchedJobId === undefined ||
        typeof record.dispatchedJobId === 'string') &&
      (record.allocationId === undefined ||
        typeof record.allocationId === 'string') &&
      (record.processPending === undefined ||
        typeof record.processPending === 'boolean')
    )
      return value as NomadSandboxRecord;
  } catch {
    // Report corrupt custody without exposing the path or record bytes.
  }
  throw new SandboxError('protocol');
}

async function openDirectory(directory: string, uid: number) {
  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const handle = await open(directory, flags).catch(() => {
    throw new SandboxError('denied');
  });
  try {
    const stat = await handle.stat();
    if (
      !stat.isDirectory() ||
      stat.uid !== uid ||
      (stat.mode & 0o077) !== 0 ||
      (await realpath(directory)) !== directory
    )
      throw new SandboxError('denied');
    return handle;
  } catch {
    await handle.close().catch(() => {});
    throw new SandboxError('denied');
  }
}

async function loadRecord(path: string, uid: number) {
  const flags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let file: FileHandle;
  try {
    file = await open(path, flags);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new SandboxError('denied');
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > maxRecordBytes
    )
      throw new SandboxError('denied');
    const contents = Buffer.alloc(maxRecordBytes + 1);
    let offset = 0;
    while (offset < contents.length) {
      const { bytesRead } = await file.read(
        contents,
        offset,
        contents.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxRecordBytes) throw new SandboxError('denied');
    return decodeRecord(contents.subarray(0, offset));
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw new SandboxError('unavailable');
  } finally {
    await file.close().catch(() => {
      throw new SandboxError('unavailable');
    });
  }
}

async function writeRecord(directory: string, path: string, contents: Buffer) {
  const temporary = join(directory, `${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function releaseLock(lock: string, directory: FileHandle) {
  try {
    await rmdir(lock);
    await directory.sync();
  } catch {
    throw new SandboxError('uncertain');
  }
}

function recordBytes(value: NomadSandboxRecord) {
  const contents = Buffer.from(JSON.stringify(value));
  if (contents.length > maxRecordBytes) throw new SandboxError('invalid');
  decodeRecord(contents);
  return contents;
}

/** Local POSIX journal in an existing private directory controlled by the host. */
export function createFileNomadSandboxJournal(
  directory: string,
): NomadSandboxJournal {
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    typeof directory !== 'string' ||
    !isAbsolute(directory)
  )
    throw new SandboxError('invalid');
  const pending = new Map<string, Promise<void>>();

  async function locked<T>(key: string, action: JournalAction<T>, uid: number) {
    const handle = await openDirectory(directory, uid);
    const lock = join(directory, `${key}.lock`);
    const path = join(directory, `${key}.json`);
    try {
      await mkdir(lock, { mode: 0o700 }).catch((error: unknown) => {
        throw new SandboxError(
          errorCode(error) === 'EEXIST' ? 'uncertain' : 'unavailable',
        );
      });
      // Keep the lock if recording acquisition or a save has an uncertain outcome.
      await handle.sync().catch(() => {
        throw new SandboxError('uncertain');
      });
      let accepting = true;
      let saveFailed = false;
      let saving = Promise.resolve();
      try {
        const saved = await loadRecord(path, uid);
        return await action(saved, (value) => {
          if (!accepting) return Promise.reject(new SandboxError('invalid'));
          const contents = recordBytes(value);
          saving = saving.then(async () => {
            try {
              await writeRecord(directory, path, contents);
              await handle.sync();
            } catch {
              saveFailed = true;
              throw new SandboxError('uncertain');
            }
          });
          // The callback may exit before awaiting a save; we still drain it below.
          void saving.catch(() => {});
          return saving;
        });
      } finally {
        accepting = false;
        try {
          await saving;
        } finally {
          if (!saveFailed) await releaseLock(lock, handle);
        }
      }
    } finally {
      await handle.close().catch(() => {
        throw new SandboxError('uncertain');
      });
    }
  }

  return {
    async withLock(id, action) {
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 1024 ||
        Buffer.from(id).toString() !== id
      )
        throw new SandboxError('invalid');
      const key = createHash('sha256').update(id).digest('hex');
      const result = (pending.get(key) ?? Promise.resolve()).then(() =>
        locked(key, action, uid),
      );
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      pending.set(key, tail);
      try {
        return await result;
      } finally {
        if (pending.get(key) === tail) pending.delete(key);
      }
    },
  };
}
