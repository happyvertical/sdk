import { afterEach, describe, expect, it } from 'vitest';
import { getDatabase } from './index';
import type { DatabaseInterface } from './shared/types';

/**
 * Issue #1685 — once the promise correlation window was full, creating any
 * promise while a SQLite transaction was open visited every operation that
 * transaction had accepted, so large transactions were quadratically slow.
 *
 * The tracking hook runs synchronously when a promise is created. These tests
 * therefore count the collection visits made by a synchronous burst of promise
 * creation instead of measuring time.
 */
describe('SQLite transaction promise tracking work (#1685)', () => {
  // Larger than the adapter's correlation window, so that every promise in the
  // measured burst evicts an older one.
  const WINDOW_OVERFLOW = 10_000;
  const BURST = 500;
  let db: DatabaseInterface | undefined;

  afterEach(async () => {
    await db?.close?.();
    db = undefined;
  });

  function createPromises(count: number): void {
    for (let i = 0; i < count; i += 1) void Promise.resolve(i);
  }

  /** Counts Set/Map lookups and iteration steps made during `run`. */
  function countCollectionVisits(run: () => void): number {
    let visits = 0;
    const restores: Array<() => void> = [];
    const count = (target: object, key: string): void => {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor) throw new Error(`missing collection method ${key}`);
      const original = descriptor.value as (...args: unknown[]) => unknown;
      Object.defineProperty(target, key, {
        ...descriptor,
        value(this: unknown, ...args: unknown[]) {
          visits += 1;
          return original.apply(this, args);
        },
      });
      restores.push(() => Object.defineProperty(target, key, descriptor));
    };
    try {
      for (const prototype of [Set.prototype, Map.prototype]) {
        count(prototype, 'has');
        count(prototype, 'forEach');
      }
      count(Object.getPrototypeOf(new Set().values()), 'next');
      count(Object.getPrototypeOf(new Map().values()), 'next');
      run();
    } finally {
      for (const restore of restores) restore();
    }
    return visits;
  }

  async function visitsPerBurst(
    operations: number,
    operation: (tx: DatabaseInterface) => Promise<unknown>,
  ): Promise<number> {
    const database = await getDatabase({
      type: 'sqlite',
      url: ':memory:',
      cache: false,
    });
    db = database;
    if (!database.transaction) throw new Error('transaction() is required');
    let visits = 0;
    await database.transaction(async (tx) => {
      for (let i = 0; i < operations; i += 1) await operation(tx);
      createPromises(WINDOW_OVERFLOW);
      visits = countCollectionVisits(() => createPromises(BURST));
    });
    await database.close?.();
    db = undefined;
    return visits;
  }

  it.each<[string, (tx: DatabaseInterface) => Promise<unknown>]>([
    ['successful operations', (tx) => tx.query('SELECT 1')],
    [
      'failures recovered by catch()',
      (tx) => tx.query('SELECT * FROM missing').catch(() => undefined),
    ],
    [
      'failures recovered by a caught await',
      async (tx) => {
        try {
          await tx.query('SELECT * FROM missing');
        } catch {
          // Awaiting transfers the rejection to a native promise.
        }
      },
    ],
  ])('does not revisit %s for each new promise', async (_name, operation) => {
    const small = await visitsPerBurst(50, operation);
    const large = await visitsPerBurst(400, operation);

    // The hook must have been active and evicting during the burst.
    expect(small).toBeGreaterThanOrEqual(BURST);
    // Eight times the operations must not cost more per promise. The previous
    // full scan made about 400 visits per promise in the large transaction.
    expect(large).toBeLessThanOrEqual(small * 2);
    expect(large).toBeLessThanOrEqual(BURST * 10);
  });
});
