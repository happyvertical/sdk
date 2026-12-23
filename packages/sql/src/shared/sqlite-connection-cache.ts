import { DatabaseError } from '@happyvertical/utils';
import { ConnectionCache } from './connection-cache';
import type { DatabaseInterface, DatabaseOptions } from './types';

export type SqliteAdapterPath = 'libsql' | 'native' | 'secure';

const sqliteConnectionCache = new ConnectionCache<DatabaseInterface>();
type SqliteCacheGroup = {
  barrier?: Promise<void>;
  failure?: unknown;
  hasFailure: boolean;
};
/** What each connection was opened for, when its caller pinned that. */
const connectionIdentity = new WeakMap<DatabaseInterface, string>();
const sqliteCacheGroups = new Map<string, SqliteCacheGroup>();

const cacheKey = (dbid: string, path: SqliteAdapterPath) =>
  `sqlite:${path}:${dbid}`;

async function closeSqliteDatabase(db: DatabaseInterface): Promise<void> {
  await db.close?.();
}

async function clearSqliteCacheGroup(dbid: string): Promise<void> {
  const group = sqliteCacheGroups.get(dbid) ?? { hasFailure: false };
  sqliteCacheGroups.set(dbid, group);
  const previous = group.barrier;
  const barrier = (previous?.catch(() => {}) ?? Promise.resolve()).then(
    async () => {
      const results = await Promise.allSettled([
        sqliteConnectionCache.evict(
          cacheKey(dbid, 'libsql'),
          closeSqliteDatabase,
        ),
        sqliteConnectionCache.evict(
          cacheKey(dbid, 'native'),
          closeSqliteDatabase,
        ),
        sqliteConnectionCache.evict(
          cacheKey(dbid, 'secure'),
          closeSqliteDatabase,
        ),
      ]);
      const failures = results.filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      if (failures.length) {
        group.failure =
          failures.length === 1
            ? failures[0].reason
            : new AggregateError(
                failures.map((failure) => failure.reason),
                'Multiple SQLite adapter paths failed to clear',
              );
        group.hasFailure = true;
        throw group.failure;
      }
      group.failure = undefined;
      group.hasFailure = false;
    },
  );
  group.barrier = barrier;
  try {
    await barrier;
  } finally {
    if (group.barrier === barrier) {
      group.barrier = undefined;
      if (!group.hasFailure) sqliteCacheGroups.delete(dbid);
    }
  }
}

async function awaitSqliteCacheGroup(dbid: string): Promise<void> {
  const group = sqliteCacheGroups.get(dbid);
  if (!group) return;
  if (group.barrier) await group.barrier;
  if (group.hasFailure) throw group.failure;
}

export async function getCachedSqliteDatabase(
  path: SqliteAdapterPath,
  options: DatabaseOptions,
  create: () => Promise<DatabaseInterface>,
  /** When given, a cached connection opened for anything else is refused. */
  identity?: string,
): Promise<DatabaseInterface> {
  const { dbid } = options;
  if (dbid && options.clearCache) {
    await clearSqliteCacheGroup(dbid);
  } else if (dbid) {
    await awaitSqliteCacheGroup(dbid);
  }

  const database = await sqliteConnectionCache.getOrCreate(
    dbid ? cacheKey(dbid, path) : undefined,
    { ...options, clearCache: false },
    async () => {
      const db = await create();
      if (identity !== undefined) connectionIdentity.set(db, identity);
      const originalClose = db.close?.bind(db);
      let closePromise: Promise<void> | undefined;
      db.close = async () => {
        if (!closePromise) {
          closePromise = originalClose?.() ?? Promise.resolve();
        }
        try {
          await closePromise;
          sqliteConnectionCache.forget(db);
        } catch (error) {
          closePromise = undefined;
          throw error;
        }
      };
      // Secure SQLite exposes a guarded public client.close() seam. Route it
      // through the same cache-aware close boundary so a direct client close
      // cannot leave a closed adapter cached under an explicit dbid.
      if ((db.client as any)?.transactionReservation === 'exclusive') {
        (db.client as any).close = db.close;
      }
      return db;
    },
    closeSqliteDatabase,
    async (db) =>
      path !== 'libsql' || (db.client as { closed?: boolean })?.closed !== true,
  );
  if (identity !== undefined && connectionIdentity.get(database) !== identity) {
    throw new DatabaseError(
      'This dbid already names a secure SQLite connection to a different file or custody boundary',
      { dbid },
    );
  }
  return database;
}
