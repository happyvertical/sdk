import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AggregateSpec,
  buildAggregate,
  buildWhere,
  type DatabaseInterface,
  getDatabase,
  raw,
  type SqlAdapterType,
} from './index';
import {
  acquireRawKeySigner,
  createRawKeySigner,
  RAW_KEY_SIGNER_KEY,
} from './shared/raw-key';
import { getNativeSqliteDatabase } from './sqlite-native';

/**
 * Condition keys and aggregate specs can arrive as data (sdk#1461). Only a key
 * minted by `raw()` in this process is SQL text, and only an allowed aggregate
 * is a function name; neither can be granted by anything inside the data.
 */

/** Everything a caller can control in a parsed JSON document. */
const fromJson = <T>(value: unknown): T => JSON.parse(JSON.stringify(value));

const EXPRESSION = 'LOWER(status) =';
/** Keys that look like a marker but were not minted by this process. */
const FORGED_KEYS: [string, string][] = [
  ['the marker used up to 0.124.5', `\u0000hv-sql-raw\u0000${EXPRESSION}`],
  ['a well-formed tag that is wrong', forge('0'.repeat(32))],
  ['another process’s key', foreignKey()],
  ['a real tag moved to another expression', transplant()],
  ['a real key with text appended', `${raw(EXPRESSION)} OR id =`],
  ['a real key with text prepended', `id ${raw(EXPRESSION)}`],
  ['a real key with the tag upper-cased', upperCaseTag()],
  ['a real key without its delimiters', raw(EXPRESSION).replaceAll('\0', '')],
];

function markerPrefix(): string {
  return raw(EXPRESSION).split('\0')[1];
}
function forge(tag: string, expression = EXPRESSION): string {
  return `\0${markerPrefix()}\0${tag}\0${expression}`;
}
function tagOf(key: string): string {
  return key.split('\0')[2];
}
function foreignKey(): string {
  return forge(createRawKeySigner(randomBytes(32))(EXPRESSION));
}
function transplant(): string {
  return forge(tagOf(raw('LOWER(name) =')));
}
function upperCaseTag(): string {
  // A tag with no letters would survive upper-casing; pick one that has some.
  for (let i = 0; ; i++) {
    const expression = `LOWER(status${i}) =`;
    const tag = tagOf(raw(expression));
    if (/[a-f]/.test(tag)) return forge(tag.toUpperCase(), expression);
  }
}

function errorOf(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

const spec = (over: Record<string, unknown>): AggregateSpec =>
  fromJson({ from: 'orders', select: [{ fn: 'count', as: 'n' }], ...over });

describe('raw() keys arriving as data', () => {
  it.each(FORGED_KEYS)('rejects %s in where', (_name, key) => {
    for (const where of [{ [key]: 'x' }, [[{ id: 1 }, { [key]: 'x' }]]]) {
      expect(() => buildWhere(fromJson(where), 1, 'postgres')).toThrow(
        'Invalid SQL identifier',
      );
      expect(() => buildAggregate(spec({ where }), 1, 'postgres')).toThrow(
        'Invalid SQL identifier',
      );
    }
  });

  it.each(FORGED_KEYS)('rejects %s in having', (_name, key) => {
    for (const having of [{ [key]: 1 }, [[{ [key]: 1 }]]]) {
      expect(() => buildAggregate(spec({ having }), 1, 'postgres')).toThrow(
        'Invalid SQL identifier',
      );
    }
  });

  it.each(FORGED_KEYS)('rejects %s in every name position', (_name, key) => {
    const col = { col: key };
    const on = { op: 'eq', left: { col: 'orders.id' }, right: { col: 'j.id' } };
    const positions: Record<string, unknown>[] = [
      { from: key },
      { fromAlias: key },
      { select: [{ column: key }] },
      { select: [{ column: 'id', as: key }] },
      { select: [{ expr: col, as: 'x' }] },
      { select: [{ fn: key, column: 'id', as: 'x' }] },
      { select: [{ fn: 'sum', column: key, as: 'x' }] },
      { select: [{ fn: 'sum', expr: col, as: 'x' }] },
      { select: [{ fn: 'count', filter: col, as: 'x' }] },
      { select: [{ bucket: 'day', column: key, as: 'x' }] },
      { select: [{ bucket: key, column: 'id', as: 'x' }] },
      { whereExpr: { op: 'and', operands: [{ op: 'not', operand: col }] } },
      { joins: [{ table: key, alias: 'j', on }] },
      { joins: [{ table: 'items', alias: key, on }] },
      { joins: [{ table: 'items', alias: 'j', type: key, on }] },
      { joins: [{ table: 'items', alias: 'j', on: { ...on, right: col } }] },
      { groupBy: [key] },
      { orderBy: key },
      { orderBy: [`id ${key}`] },
    ];
    for (const over of positions) {
      expect(
        () => buildAggregate(spec(over), 1, 'postgres'),
        Object.keys(over)[0],
      ).toThrow();
    }
  });

  it('does not wrap a marker it did not create', () => {
    for (const [, key] of FORGED_KEYS.filter(([, k]) => k.includes('\0'))) {
      expect(() => raw(key)).toThrow('NUL');
    }
  });
});

describe('raw() keys in process', () => {
  it('is stable, idempotent and distinct per expression', () => {
    expect(raw(EXPRESSION)).toBe(raw(`  ${EXPRESSION} `));
    expect(raw(raw(EXPRESSION))).toBe(raw(EXPRESSION));
    expect(tagOf(raw('a ='))).not.toBe(tagOf(raw('b =')));
  });

  it('survives everything that rebuilds an object by its string keys', () => {
    // A dropped key would widen the statement, so each copy must keep it.
    const where = { [raw(EXPRESSION)]: 'paid' };
    const expected = { sql: 'WHERE LOWER(status) = $1', values: ['paid'] };
    for (const copy of [
      { ...where },
      Object.fromEntries(Object.entries(where)),
      fromJson<typeof where>(where),
      structuredClone(where),
      Object.assign(Object.create(null), where),
    ]) {
      expect(buildWhere(copy)).toEqual(expected);
    }
  });

  it('is honoured in where, OR groups and having for every dialect', () => {
    for (const dialect of [
      'sqlite',
      'postgres',
      'duckdb',
      'json',
    ] as SqlAdapterType[]) {
      const built = buildAggregate(
        {
          from: 'orders',
          select: [{ fn: 'sum', column: 'total', as: 'revenue' }],
          where: [[{ [raw(EXPRESSION)]: 'paid' }], [{ id: 1 }]],
          having: { [raw('MIN(total) >')]: 5, 'revenue >': 1 },
        },
        1,
        dialect,
      );
      expect(built.sql).toBe(
        'SELECT SUM(total) AS revenue FROM orders WHERE (LOWER(status) = $1) OR (id = $2) HAVING MIN(total) > $3 AND SUM(total) > $4',
      );
      expect(built.values).toEqual(['paid', 1, 5, 1]);
    }
  });

  it('tags with HMAC-SHA-256 over the UTF-16 text', () => {
    const secret = randomBytes(32);
    const sign = createRawKeySigner(secret);
    for (const length of [0, 1, 27, 28, 31, 32, 33, 59, 60, 64, 500]) {
      for (const unit of ['a', 'é', '\ud800', '😀']) {
        const text = unit.repeat(length);
        expect(sign(text)).toBe(
          createHmac('sha256', secret)
            .update(Buffer.from(text, 'utf16le').swap16())
            .digest('hex')
            .slice(0, 32),
        );
      }
    }
  });
});

describe('raw() keys across copies of the package', () => {
  async function freshCopy() {
    vi.resetModules();
    return import('./index');
  }

  it('honours a key minted by another copy in the same process', async () => {
    const a = await freshCopy();
    const b = await freshCopy();
    expect(a.raw).not.toBe(b.raw);
    expect(b.buildWhere({ [a.raw(EXPRESSION)]: 'paid' }).sql).toBe(
      'WHERE LOWER(status) = $1',
    );
    expect(b.raw(EXPRESSION)).toBe(a.raw(EXPRESSION));
  });

  it('is an invalid identifier to a copy released before this marker', () => {
    // Up to 0.124.5 only this prefix was raw, so the new key fails closed there.
    expect(raw(EXPRESSION).startsWith('\0hv-sql-raw\0')).toBe(false);
  });

  it('shares one locked, non-enumerable slot', () => {
    const host = {};
    const first = acquireRawKeySigner(host);
    expect(acquireRawKeySigner(host)).toBe(first);
    expect(
      Object.getOwnPropertyDescriptor(host, RAW_KEY_SIGNER_KEY),
    ).toMatchObject({
      enumerable: false,
      writable: false,
      configurable: false,
    });
  });

  it('falls back to a private signer when the slot is unusable', () => {
    const hosts = [
      Object.freeze({}),
      { [RAW_KEY_SIGNER_KEY]: 'foreign' },
      { [RAW_KEY_SIGNER_KEY]: () => 'not frozen' },
      Object.defineProperty({}, RAW_KEY_SIGNER_KEY, {
        get() {
          throw new Error('trap');
        },
      }),
    ];
    const tags = hosts.map((host) => acquireRawKeySigner(host)(EXPRESSION));
    for (const tag of tags) expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(tags).size).toBe(tags.length);
  });
});

describe('aggregate functions', () => {
  const select = (fn: unknown, over: Record<string, unknown> = {}) =>
    spec({ select: [{ fn, column: 'total', as: 'x', ...over }] });

  it('accepts the standard aggregates in any case', () => {
    for (const fn of ['count', 'SUM', 'Avg', 'min', 'max']) {
      expect(buildAggregate(select(fn), 1, 'postgres').sql).toBe(
        `SELECT ${fn.toUpperCase()}(total) AS x FROM orders`,
      );
    }
  });

  it.each([
    'pg_sleep',
    'median',
    'pg_catalog.count',
    'count.sum',
    'date_trunc',
    'constructor',
    '__proto__',
    '',
    ' count',
    'count ',
    'count(',
    'ſum',
    null,
    1,
    ['count'],
    { toString: 'count' },
  ])('rejects %j without an opt-in', (fn) => {
    for (const over of [
      {},
      { distinct: true },
      { column: undefined },
      { column: undefined, expr: { col: 'total' } },
      { filter: { op: 'gt', left: { col: 'total' }, right: { value: 1 } } },
    ]) {
      expect(() => buildAggregate(select(fn, over), 1, 'postgres')).toThrow(
        /^Unsupported aggregate function|cannot take an expr or filter/,
      );
    }
  });

  it('reads the function name once', () => {
    let reads = 0;
    const item = {
      get fn() {
        return reads++ === 0 ? 'count' : 'pg_sleep';
      },
      column: 'total',
      as: 'x',
    };
    expect(buildAggregate({ from: 'orders', select: [item] }).sql).toBe(
      'SELECT COUNT(total) AS x FROM orders',
    );
  });

  it('cannot be opted in from the spec', () => {
    for (const over of [
      { allowFunctions: ['median'] },
      { options: { allowFunctions: ['median'] } },
    ]) {
      const item = { fn: 'median', column: 'total', as: 'x', ...over };
      expect(() =>
        buildAggregate(spec({ select: [item], ...over }), 1, 'duckdb'),
      ).toThrow('Unsupported aggregate function');
    }
  });

  it('accepts a function the calling code lists', () => {
    const allowFunctions = ['median', 'Stats.P95'];
    const build = (fn: string, over = {}) =>
      buildAggregate(select(fn, over), 1, 'duckdb', { allowFunctions }).sql;
    expect(build('MEDIAN')).toBe('SELECT MEDIAN(total) AS x FROM orders');
    expect(build('stats.p95', { distinct: true })).toBe(
      'SELECT STATS.P95(DISTINCT total) AS x FROM orders',
    );
    expect(build('sum')).toBe('SELECT SUM(total) AS x FROM orders');
    expect(() => build('mode')).toThrow('Unsupported aggregate function');
  });

  it('keeps expr and filter to the standard aggregates', () => {
    const options = { allowFunctions: ['median'] };
    for (const over of [
      { column: undefined, expr: { col: 'total' } },
      { filter: { op: 'gt', left: { col: 'total' }, right: { value: 1 } } },
    ]) {
      expect(() =>
        buildAggregate(select('median', over), 1, 'duckdb', options),
      ).toThrow('cannot take an expr or filter');
    }
  });

  it('rejects an opt-in list that is not plain function names', () => {
    for (const allowFunctions of [
      'median',
      ['median('],
      ['a b'],
      [''],
      [1],
      ['a..b'],
    ]) {
      expect(() =>
        buildAggregate(select('sum'), 1, 'duckdb', { allowFunctions } as never),
      ).toThrow('allowFunctions');
    }
  });

  it('reaches having and orderBy through the alias only', () => {
    const base = {
      select: [{ fn: 'median', column: 'total', as: 'mid' }],
      having: { 'mid >': 1 },
      orderBy: 'mid DESC',
    };
    expect(
      buildAggregate(spec(base), 1, 'duckdb', { allowFunctions: ['median'] })
        .sql,
    ).toBe(
      'SELECT MEDIAN(total) AS mid FROM orders HAVING MEDIAN(total) > $1 ORDER BY mid DESC',
    );
    for (const over of [
      { having: { 'median(total) >': 1 } },
      { orderBy: 'median(total) DESC' },
      { groupBy: ['median(total)'] },
      { whereExpr: { op: 'median', operand: { col: 'total' } } },
      { where: { 'median(total) >': 1 } },
    ]) {
      expect(() =>
        buildAggregate(spec(over), 1, 'duckdb', { allowFunctions: ['median'] }),
      ).toThrow();
    }
  });
});

describe('error text and context', () => {
  const tag = () => tagOf(raw(EXPRESSION));

  it('does not repeat a tag when a key is refused', () => {
    const key = raw(EXPRESSION);
    for (const run of [
      () => buildWhere({ [`id ${key}`]: 1 }),
      () => buildWhere({ [`${key} OR id =`]: 1 }),
      () => raw(`x${key}`),
      () => buildAggregate(spec({ groupBy: [key] })),
      () => buildAggregate(spec({ from: key })),
      () => buildAggregate(spec({ select: [{ fn: key, as: 'x' }] })),
    ]) {
      const error = errorOf(run);
      expect(`${error.message}${error.stack}`).not.toContain(tag());
    }
  });
});

const ADAPTERS = ['sqlite', 'sqlite-native', 'duckdb', 'json', 'pglite'];

describe.each(ADAPTERS)('%s adapter', (adapter) => {
  let db: DatabaseInterface;
  let directory: string;
  let table: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sdk-query-input-'));
    const cache = { cache: false };
    db =
      adapter === 'sqlite-native'
        ? await getNativeSqliteDatabase({ url: ':memory:', ...cache })
        : adapter === 'json'
          ? await getDatabase({
              type: 'json',
              url: directory,
              autoRegister: false,
              writeStrategy: 'manual',
              ...cache,
            })
          : await getDatabase({
              type: adapter,
              url: adapter === 'pglite' ? 'memory://' : ':memory:',
              ...(adapter === 'duckdb' ? { autoRegisterJSON: false } : {}),
              ...cache,
            } as never);
    table = `input_${randomUUID().replaceAll('-', '')}`;
    await db.query(
      `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, status TEXT, total INTEGER)`,
    );
    await db.insert(table, [
      { id: 1, status: 'PAID', total: 5 },
      { id: 2, status: 'paid', total: 7 },
      { id: 3, status: 'open', total: 9 },
    ]);
  });

  afterAll(async () => {
    await db?.close?.();
    await rm(directory, { recursive: true, force: true });
  });

  const paid = () => ({ [raw(EXPRESSION)]: 'paid' });

  it('refuses a forged key in every method that takes a where', async () => {
    for (const [, key] of FORGED_KEYS) {
      const where = fromJson<Record<string, unknown>>({ [key]: 'paid' });
      const runs: (() => Promise<unknown>)[] = [
        () => db.get(table, where),
        () => db.list(table, where),
        () => db.list(table, [[where]]),
        () => db.count(table, where),
        () => db.update(table, where, { total: 0 }),
        () => db.delete(table, where),
        () => db.getOrInsert(table, where, { id: 9, status: 'x', total: 0 }),
      ];
      for (const run of runs) {
        // `count` wraps the refusal, so look through the context as well.
        const error = await run().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        const { message, context } = error as Error & {
          context?: { originalError?: unknown };
        };
        expect(`${message} ${context?.originalError}`).toContain(
          'Invalid SQL identifier',
        );
      }
    }
    expect(await db.count(table)).toBe(3);
  });

  it('applies a raw() key as the only condition', async () => {
    expect(await db.count(table, paid())).toBe(2);
    expect(await db.list(table, paid())).toHaveLength(2);
    expect(await db.get(table, paid())).toMatchObject({ total: 5 });
    expect(
      await db.list(table, [[paid(), { 'total >': 5 }], [{ id: 3 }]]),
    ).toHaveLength(2);
    await db.update(table, { ...paid(), id: 2 }, { total: 70 });
    expect(await db.get(table, { id: 1 })).toMatchObject({ total: 5 });
    expect(await db.get(table, { id: 2 })).toMatchObject({ total: 70 });
    await db.insert(table, { id: 4, status: 'gone', total: 1 });
    await db.delete(table, { [raw(EXPRESSION)]: 'gone' });
    expect(await db.count(table)).toBe(3);
  });

  it('shows the expression but not the tag in a failure', async () => {
    const key = raw('no_such_function(status) =');
    const errors: unknown[] = [];
    for (const run of [
      () => db.count(table, { [key]: 1 }),
      () => db.delete(table, { [key]: 1 }),
      () => db.update(table, { [key]: 1 }, { total: 1 }),
      () => db.list(table, { [key]: 1 }),
      // Raw keys are conditions only, never column names.
      () => db.insert(table, { [key]: 1 }),
      () =>
        db.getOrInsert(
          table,
          { [raw('LOWER(status) =')]: `missing-${adapter}` },
          { id: 50, status: 'other', total: 0 },
        ),
    ]) {
      errors.push(
        await run().then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
    }
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      const { message, context, stack } = error as Error & { context: unknown };
      const text = `${message}${stack}${JSON.stringify(error)}${JSON.stringify(context)}`;
      expect(text).not.toContain(tagOf(key));
      expect(text).not.toContain(tagOf(raw('LOWER(status) =')));
    }
    await db.delete(table, { id: 50 });
  });

  it('runs an aggregate with a raw() key and refuses a forged one', async () => {
    const dialect = {
      'sqlite-native': 'sqlite',
      pglite: 'postgres',
    }[adapter] as SqlAdapterType | undefined;
    const build = (where: Record<string, unknown>) =>
      buildAggregate(
        {
          from: table,
          select: [{ fn: 'count', as: 'n' }],
          where,
          having: { [raw('COUNT(*) >')]: 0 },
        },
        1,
        dialect ?? (adapter as SqlAdapterType),
      );
    const { sql, values } = build(paid());
    const { rows } = await db.query(sql, values);
    expect(Number(rows[0].n)).toBe(2);
    expect(() => build(fromJson({ [FORGED_KEYS[0][1]]: 1 }))).toThrow(
      'Invalid SQL identifier',
    );
  });
});
