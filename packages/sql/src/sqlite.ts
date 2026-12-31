import {
  AsyncLocalStorage,
  createHook,
  executionAsyncId,
  executionAsyncResource,
} from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { DatabaseError } from '@happyvertical/utils';
import type { Client, InArgs, InStatement, Transaction } from '@libsql/client';
import { DatabaseSchemaManager } from './schema-manager';
import {
  createSecureSqliteClient,
  requireAppPrivateRoot,
  type SecureSqliteWindowsCustody,
  usesAppPrivateRoot,
} from './secure-sqlite-client';
import {
  assertIntrospectionTableName,
  generateAddColumnStatement,
  generateCreateIndexStatement,
  quoteSqliteColumnName,
  validateColumnName,
  validateColumnNames,
  validateIndexName,
  validatePlainColumnName,
  validateTableName,
} from './shared/alter-utils';
import {
  generateMemoryDbId,
  refuseUnusedClientOption,
} from './shared/client-option';
import { validateDatabaseCacheOptions } from './shared/connection-cache';
import {
  createHandleProvenance,
  type TransactionScopeKind,
} from './shared/handle-provenance';
import { describeWhere } from './shared/raw-key';
import { redactDatabaseUrl } from './shared/redact-database-url';
import { getCachedSqliteDatabase } from './shared/sqlite-connection-cache';
import {
  createSqliteReopenOptions,
  libsqlFileUrl,
  remoteSqliteUrl,
  trackSqliteFile,
} from './shared/sqlite-engine';
import {
  createTransactionLock,
  DEFAULT_TRANSACTION_QUEUE_TIMEOUT_MS,
} from './shared/transaction-lock';
import type {
  ColumnDefinitionWithName,
  DatabaseInterface,
  DatabaseOptions,
  GetTableSchemaOptions,
  IndexDefinition,
  QueryResult,
  SchemaInitializationOptions,
  SqliteCapabilitiesOptions,
  TableColumnInfo,
  TableInterface,
  TableSchemaInfo,
  TransactionHandle,
  UpsertOptions,
} from './shared/types';
import { resolveSchemas } from './shared/types';
import {
  buildAdapterWhere as buildWhere,
  formatDbError,
  resolveInsertColumns,
  wrapDatabaseError,
} from './shared/utils';

/**
 * Connection cache for in-memory databases with memoryId
 * Enables sharing of :memory: databases across multiple getDatabase() calls
 */
const NULL_AWARE_UPSERT_MAX_ATTEMPTS = 8;
const NULL_AWARE_UPSERT_BASE_DELAY_MS = 25;
const nullAwareUpsertLocks = new Map<string, Promise<void>>();

interface SqliteTransactionClientLike {
  readonly closed: boolean;
  execute(statement: any): Promise<any>;
  executeScoped?(statement: InStatement): Promise<any>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): void;
}

interface SqliteClientLike {
  readonly transactionReservation?: 'exclusive';
  execute(statement: any): Promise<any>;
  transaction(mode?: any): Promise<SqliteTransactionClientLike>;
  close(): void | Promise<void>;
}

type SqliteExecutor = Pick<SqliteClientLike, 'execute'> &
  Partial<Pick<SqliteTransactionClientLike, 'closed' | 'executeScoped'>>;

const MANAGED_TRANSACTION_CONTROL_KEYWORDS = new Set([
  'begin',
  'commit',
  'end',
  'release',
  'rollback',
  'savepoint',
]);

function firstSqlKeyword(sql: string): string | undefined {
  let offset = 0;
  while (offset < sql.length) {
    const remaining = sql.slice(offset);
    const whitespace = remaining.match(/^\s+/)?.[0];
    if (whitespace) {
      offset += whitespace.length;
      continue;
    }
    if (remaining.startsWith('--')) {
      const newline = remaining.indexOf('\n', 2);
      if (newline === -1) return undefined;
      offset += newline + 1;
      continue;
    }
    if (remaining.startsWith('/*')) {
      const end = remaining.indexOf('*/', 2);
      if (end === -1) return undefined;
      offset += end + 2;
      continue;
    }
    if (remaining.startsWith(';')) {
      offset += 1;
      continue;
    }
    return remaining.match(/^[A-Za-z]+/)?.[0]?.toLowerCase();
  }
  return undefined;
}

function prepareManagedStatement(statement: any): any {
  const sql = typeof statement === 'string' ? statement : statement?.sql;
  if (
    typeof sql === 'string' &&
    MANAGED_TRANSACTION_CONTROL_KEYWORDS.has(firstSqlKeyword(sql) ?? '')
  ) {
    throw new DatabaseError(
      'Transaction-control SQL is managed by the SQLite transaction scope',
      {
        hint: 'Use transaction(), beginTransaction(), commit(), or rollback() instead of issuing BEGIN, COMMIT, ROLLBACK, SAVEPOINT, or RELEASE as raw SQL.',
      },
    );
  }

  // Validate and execute the same immutable statement snapshot. A getter or
  // Proxy must not be able to present harmless SQL to the transaction-control
  // guard and different SQL to the queued driver acquisition.
  if (typeof statement === 'object' && statement !== null) {
    const args = statement.args;
    return {
      sql,
      args: Array.isArray(args) ? [...args] : args,
    };
  }
  return statement;
}

// Hrana treats $N as a named parameter, but SDK predicates supply an array.
// SQLite's ?N addresses the same numbered slot even when reordered or reused.
// Skip comments, literals and identifiers (bare SQLite names can contain $).
const remoteParameterToken =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|[a-zA-Z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|[$:@][\w$\u0080-\uFFFF]+(?:::[\w$\u0080-\uFFFF]+)*(?:\([^)]*\))?/g;

function prepareRemoteStatement(statement: InStatement): InStatement {
  if (typeof statement !== 'object' || !Array.isArray(statement.args)) {
    return statement;
  }
  return {
    ...statement,
    sql: statement.sql.replace(remoteParameterToken, (token: string) =>
      /^\$[1-9]\d*$/.test(token) ? `?${token.slice(1)}` : token,
    ),
  };
}

// Older Hrana servers may keep a stream open after an ON CONFLICT ROLLBACK
// or a trigger's RAISE(ROLLBACK), allowing later statements to autocommit.
// Keep a guard savepoint open and release it before every new statement.
// If the transaction is gone, that release fails and Hrana skips the rest of
// the batch. On a user statement failure, the same check preserves ordinary
// ABORT/FAIL handling when the transaction is still active.
async function guardRemoteTransaction(
  tx: Transaction,
): Promise<SqliteTransactionClientLike> {
  const savepoint = 'SAVEPOINT hv_remote_statement';
  const release = `RELEASE ${savepoint}`;
  // Hrana begins on the first statement. Acquire the write lock and install
  // the guard before exposing the scope to application code.
  await tx.execute(savepoint);
  let aborted: { error: unknown } | undefined;
  const assertActive = () => {
    if (aborted) throw aborted.error;
  };
  const abort = (error: unknown) => {
    aborted = { error };
    tx.close();
  };

  return {
    get closed() {
      return tx.closed;
    },
    async execute(statement: InStatement) {
      assertActive();
      try {
        const [, result] = await tx.batch([release, statement, savepoint]);
        return result;
      } catch (error) {
        // Internal savepoint control failed, so its state cannot be trusted.
        abort(error);
        throw error;
      }
    },
    async executeScoped(statement) {
      assertActive();
      try {
        const [, , result] = await tx.batch([release, savepoint, statement]);
        return result;
      } catch (error) {
        if (
          (error as { statementIndex?: unknown } | undefined)
            ?.statementIndex === 2
        ) {
          try {
            await tx.batch([release, savepoint]);
          } catch {
            abort(error);
          }
        } else {
          abort(error);
        }
        throw error;
      }
    },
    async commit() {
      assertActive();
      await tx.commit();
    },
    rollback: () => tx.rollback(),
    close: () => tx.close(),
  };
}

function remoteLibSqlUrl(url: string): string | undefined {
  return remoteSqliteUrl(url);
}

interface InvocationBarrier {
  run<T>(work: () => Promise<T>): Promise<T>;
  close(work: () => void | Promise<void>): Promise<void>;
}

/**
 * Orders secure adapter calls at public invocation time.
 *
 * The reservation is appended before this function returns a promise. A later
 * `close()` therefore cannot overtake an operation while it awaits an internal
 * transaction/upsert lock before publishing work to the driver queue.
 */
function createInvocationBarrier(): InvocationBarrier {
  let tail = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  let state: 'open' | 'closing' | 'closed' = 'open';

  const run = <T>(work: () => Promise<T>): Promise<T> => {
    if (state !== 'open') {
      return Promise.reject(
        new DatabaseError('Secure SQLite adapter is closing or closed', {}),
      );
    }

    const previous = tail;
    let release: () => void = () => {};
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent;
    });
    tail = previous.then(
      () => current,
      () => current,
    );

    return previous.then(work, work).finally(release);
  };

  const close = (work: () => void | Promise<void>): Promise<void> => {
    if (state === 'closed') return Promise.resolve();
    if (closePromise) return closePromise;

    state = 'closing';
    closePromise = tail.then(work, work).then(
      () => {
        state = 'closed';
      },
      (error) => {
        state = 'open';
        closePromise = undefined;
        throw error;
      },
    );
    tail = closePromise.then(
      () => undefined,
      () => undefined,
    );
    return closePromise;
  };

  return { run, close };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toSafeSqliteCount(value: unknown): number {
  const count = typeof value === 'bigint' ? value : BigInt(String(value ?? 0));
  if (count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DatabaseError('SQLite count exceeds the safe integer range', {
      value: String(value),
      maximum: Number.MAX_SAFE_INTEGER,
    });
  }
  return Number(count);
}

function combineTransactionFailures(
  primary: unknown,
  secondary: unknown,
): AggregateError {
  return new AggregateError(
    [primary, secondary],
    'Transaction callback and accepted transaction work both failed',
    { cause: primary },
  );
}

interface PromiseObservation {
  observed: boolean;
  error?: unknown;
  branches?: Set<PromiseObservation>;
  handlers: Set<Promise<void>>;
  nativeTransfers: Set<Promise<unknown>>;
  unhandledNativeTransfers: Set<Promise<unknown>>;
  nativeCorrelationIds: Set<number>;
  nativeTrackingActive?: boolean;
  nativeCorrelationIncomplete?: boolean;
  suppressIntrinsicRecovery?: number;
  propagateFailureToParent?: PromiseObservation;
}

const activeNativeTransferObservations = new Set<PromiseObservation>();
// Correlation state is keyed by async id only. Allocating a WeakRef per
// promise would pin every promise created while a transaction is open until
// the current macrotask ends (V8's KeepDuringJob set), so SQLite work that
// never yields would grow the heap without bound (#1320). The adopting
// promise is instead captured at the native assimilation `then()` call.
const nativePromiseTriggers = new Map<number, number>();
// Tracked observations by each still-tracked async id they correlate with, so
// evicting an id visits only its holders rather than every operation accepted
// by the open transactions (#1685). Keys are always a subset of the
// `nativePromiseTriggers` keys, so the same cap applies to them.
const nativeCorrelationHolders = new Map<number, Set<PromiseObservation>>();
const nativePromiseIds = new WeakMap<Promise<unknown>, number>();
const nativePromiseWatermarks = new WeakMap<Promise<unknown>, number>();
let latestNativePromiseId = 0;
let nativePromiseTrackingUsers = 0;
const MAX_TRACKED_PROMISE_RESOURCES = 8_192;
const nativePromiseHook = createHook({
  init(asyncId, type, triggerAsyncId, resource) {
    if (type === 'PROMISE') {
      latestNativePromiseId = Math.max(latestNativePromiseId, asyncId);
      nativePromiseTriggers.set(asyncId, triggerAsyncId);
      nativePromiseIds.set(resource as Promise<unknown>, asyncId);
      while (nativePromiseTriggers.size > MAX_TRACKED_PROMISE_RESOURCES) {
        const oldest = nativePromiseTriggers.keys().next().value;
        if (oldest === undefined) break;
        nativePromiseTriggers.delete(oldest);
        const holders = nativeCorrelationHolders.get(oldest);
        if (!holders) continue;
        nativeCorrelationHolders.delete(oldest);
        for (const observation of holders) {
          if (!observation.observed) {
            observation.nativeCorrelationIncomplete = true;
          }
        }
      }
    }
  },
  destroy(asyncId) {
    nativePromiseTriggers.delete(asyncId);
    nativeCorrelationHolders.delete(asyncId);
  },
});
let nativeTransferListenerInstalled = false;
type UnhandledRejectionMode =
  | 'none'
  | 'strict'
  | 'throw'
  | 'warn'
  | 'warn-with-error-code';
function configuredUnhandledRejectionMode(): UnhandledRejectionMode {
  const configured = `${process.env.NODE_OPTIONS ?? ''} ${process.execArgv.join(' ')}`;
  const modes = [
    ...configured.matchAll(
      /--unhandled-rejections(?:=|\s+)(warn-with-error-code|none|strict|throw|warn)\b/g,
    ),
  ];
  return (modes.at(-1)?.[1] as UnhandledRejectionMode | undefined) ?? 'throw';
}

function promisesAreRelated(
  rejectedPromise: Promise<unknown>,
  transferPromise: Promise<unknown>,
): boolean {
  const rejectedId = nativePromiseIds.get(rejectedPromise);
  const transferId = nativePromiseIds.get(transferPromise);
  if (rejectedId === undefined || transferId === undefined) return false;
  if (rejectedId > (nativePromiseWatermarks.get(transferPromise) ?? -1)) {
    return false;
  }
  if (rejectedId === transferId) return true;

  const isAncestor = (ancestor: number, descendant: number): boolean => {
    let current = descendant;
    while (nativePromiseTriggers.has(current)) {
      current = nativePromiseTriggers.get(current) ?? 0;
      if (current === ancestor) return true;
      if (current === 0) break;
    }
    return false;
  };
  if (
    isAncestor(rejectedId, transferId) ||
    isAncestor(transferId, rejectedId)
  ) {
    return true;
  }

  // Promise combinators allocate their result immediately before per-element
  // adoption promises under the same async trigger.
  return (
    rejectedId === transferId - 1 &&
    nativePromiseTriggers.get(rejectedId) ===
      nativePromiseTriggers.get(transferId)
  );
}

const recordUnhandledNativeTransfer = (
  reason: unknown,
  rejectedPromise: Promise<unknown>,
) => {
  let matched = false;
  for (const observation of activeNativeTransferObservations) {
    for (const transferPromise of observation.nativeTransfers) {
      if (promisesAreRelated(rejectedPromise, transferPromise)) {
        observation.unhandledNativeTransfers.add(transferPromise);
        observation.observed = false;
        matched = true;
      }
    }
  }
  // Merely observing a transaction-owned rejection must not suppress Node's
  // default fatal handling for an unrelated rejection. If another application
  // listener exists, it already owns that policy; otherwise reproduce the
  // default fail-fast outcome outside this event dispatch.
  if (!matched && process.listenerCount('unhandledRejection') === 1) {
    const mode = configuredUnhandledRejectionMode();
    if (mode === 'none' || mode === 'strict') return;
    // Node emits its own warnings in `warn` mode even when a listener exists.
    if (mode === 'warn') return;
    if (mode === 'warn-with-error-code') {
      process.emitWarning(
        reason instanceof Error
          ? (reason.stack ?? reason.message)
          : String(reason),
        { type: 'UnhandledPromiseRejectionWarning' },
      );
      process.exitCode = 1;
      return;
    }
    const error =
      reason instanceof Error
        ? reason
        : new Error(`Unhandled promise rejection: ${String(reason)}`, {
            cause: reason,
          });
    queueMicrotask(() => {
      // A capture callback is Node's higher-priority uncaught-exception
      // boundary. Throw normally so Node invokes it without also dispatching
      // the process event listeners installed by a test runner or host.
      if (process.hasUncaughtExceptionCaptureCallback()) throw error;
      if (process.listenerCount('uncaughtException') > 0) {
        const emitProcessEvent = process.emit as (
          event: string,
          ...args: unknown[]
        ) => boolean;
        emitProcessEvent.call(
          process,
          'uncaughtExceptionMonitor',
          error,
          'unhandledRejection',
        );
        emitProcessEvent.call(
          process,
          'uncaughtException',
          error,
          'unhandledRejection',
        );
        return;
      }
      throw error;
    });
  }
};

function retainNativePromiseTracking(observation: PromiseObservation): void {
  if (observation.nativeTrackingActive) return;
  observation.nativeTrackingActive = true;
  nativePromiseTrackingUsers += 1;
  if (nativePromiseTrackingUsers === 1) nativePromiseHook.enable();
}

function releaseNativePromiseTracking(observation: PromiseObservation): void {
  if (!observation.nativeTrackingActive) return;
  observation.nativeTrackingActive = false;
  for (const correlationId of observation.nativeCorrelationIds) {
    const holders = nativeCorrelationHolders.get(correlationId);
    if (holders?.delete(observation) && holders.size === 0) {
      nativeCorrelationHolders.delete(correlationId);
    }
  }
  nativePromiseTrackingUsers -= 1;
  if (nativePromiseTrackingUsers === 0) {
    nativePromiseHook.disable();
    nativePromiseTriggers.clear();
    nativeCorrelationHolders.clear();
  }
}

/** Records that evicting `correlationId` leaves `observation` incomplete. */
function addNativeCorrelation(
  observation: PromiseObservation,
  correlationId: number,
): void {
  observation.nativeCorrelationIds.add(correlationId);
  // Only observations retained by an open transaction react to eviction, and
  // an id that is no longer tracked can never be evicted.
  if (
    !observation.nativeTrackingActive ||
    !nativePromiseTriggers.has(correlationId)
  ) {
    return;
  }
  const holders = nativeCorrelationHolders.get(correlationId);
  if (holders) holders.add(observation);
  else nativeCorrelationHolders.set(correlationId, new Set([observation]));
}

/**
 * Returns the resource executing a native assimilation `then()` call. During
 * the PromiseResolveThenableJob this is the native Promise adopting the
 * observed one; the rejection reaction later runs under a derived promise
 * whose trigger is that same adopting promise.
 */
function currentAdoptionCandidate(): unknown {
  return executionAsyncResource();
}

function recordNativePromiseTransfer(
  observation: PromiseObservation,
  adoptionCandidate: unknown,
): void {
  const executionId = executionAsyncId();
  const adoptionId = nativePromiseTriggers.get(executionId) ?? executionId;
  // Accept the candidate only when Node's still-tracked async id graph names
  // it as the adopting promise. Otherwise leave the failed operation
  // unobserved so transaction draining fails closed.
  if (
    !nativePromiseTriggers.has(adoptionId) ||
    !utilTypes.isPromise(adoptionCandidate) ||
    nativePromiseIds.get(adoptionCandidate as Promise<unknown>) !== adoptionId
  ) {
    return;
  }
  const adoptingPromise = adoptionCandidate as Promise<unknown>;
  observation.nativeTransfers.add(adoptingPromise);
  // Native adoption is recovery unless its derived Promise later reaches the
  // unhandled-rejection event. Record that event below before drain commits.
  observation.observed = true;
  nativePromiseWatermarks.set(adoptingPromise, latestNativePromiseId);
  let correlationId = adoptionId;
  addNativeCorrelation(observation, correlationId);
  while (nativePromiseTriggers.has(correlationId)) {
    correlationId = nativePromiseTriggers.get(correlationId) ?? 0;
    if (correlationId === 0) break;
    addNativeCorrelation(observation, correlationId);
  }
  activeNativeTransferObservations.add(observation);
  if (!nativeTransferListenerInstalled) {
    process.prependListener(
      'unhandledRejection',
      recordUnhandledNativeTransfer,
    );
    nativeTransferListenerInstalled = true;
  }
}

async function settleNativePromiseTransfers(
  observations: Iterable<PromiseObservation>,
): Promise<void> {
  const observed = expandPromiseObservations(observations);
  const transferred = observed.filter(
    (observation) => observation.nativeTransfers.size > 0,
  );
  if (transferred.length === 0) {
    for (const observation of observed)
      releaseNativePromiseTracking(observation);
    return;
  }

  // Native adoption does not expose the adopting Promise. The listener is
  // installed when rejection transfers, so this checkpoint distinguishes a
  // caught await/combinator from a detached rejection even if the callback
  // crossed an earlier macrotask before reaching its drain.
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

  for (const observation of transferred) {
    if (
      !observation.nativeCorrelationIncomplete &&
      [...observation.nativeTransfers].every(
        (promise) => !observation.unhandledNativeTransfers.has(promise),
      )
    ) {
      observation.observed = true;
    }
    activeNativeTransferObservations.delete(observation);
  }
  for (const observation of observed) releaseNativePromiseTracking(observation);
  if (
    nativeTransferListenerInstalled &&
    activeNativeTransferObservations.size === 0
  ) {
    process.off('unhandledRejection', recordUnhandledNativeTransfer);
    nativeTransferListenerInstalled = false;
  }
}

function expandPromiseObservations(
  observations: Iterable<PromiseObservation>,
): PromiseObservation[] {
  const expanded = new Set<PromiseObservation>();
  for (const observation of observations) {
    expanded.add(observation);
    for (const branch of observation.branches ?? []) expanded.add(branch);
  }
  return [...expanded];
}

function isNativePromiseAssimilation(
  onFulfilled: unknown,
  onRejected: unknown,
): boolean {
  const anonymousPromiseResolver = (handler: {
    name: string;
    length: number;
  }): boolean =>
    handler.name === '' &&
    handler.length === 1 &&
    /\{\s*\[native code\]\s*\}/.test(Function.prototype.toString.call(handler));
  return (
    typeof onFulfilled === 'function' &&
    typeof onRejected === 'function' &&
    anonymousPromiseResolver(onFulfilled) &&
    anonymousPromiseResolver(onRejected)
  );
}

function looksLikeNativePromiseCapabilityExecutor(executor: unknown): boolean {
  return (
    typeof executor === 'function' &&
    !utilTypes.isProxy(executor) &&
    executor.name === '' &&
    executor.length === 2 &&
    /\{\s*\[native code\]\s*\}/.test(Function.prototype.toString.call(executor))
  );
}

function isConsumedPromiseCapabilityExecutor(
  executor: (
    resolve: (value: unknown) => void,
    reject: (reason?: any) => void,
  ) => void,
): boolean {
  try {
    executor(
      () => undefined,
      () => undefined,
    );
    return false;
  } catch (error) {
    return (
      error instanceof TypeError &&
      error.message ===
        'Promise executor has already been invoked with non-undefined arguments'
    );
  }
}

/**
 * Returns a native Promise chain that records rejection handling per derived
 * branch. A handler transfers responsibility from its parent to a branch-local
 * observation, so catching one sibling cannot hide another detached failure.
 */
function withRejectionObservation<T>(
  source: Promise<T>,
  rootObservation: PromiseObservation,
): Promise<T> {
  retainNativePromiseTracking(rootObservation);
  const wrap = <U>(
    promise: Promise<U>,
    observation: PromiseObservation = rootObservation,
  ): Promise<U> => {
    const createStandaloneObservation = (): PromiseObservation => ({
      observed: false,
      handlers: new Set(),
      nativeTransfers: new Set(),
      unhandledNativeTransfers: new Set(),
      nativeCorrelationIds: new Set(),
    });
    const suppressIntrinsicRecovery = <V>(
      callback: () => V,
      targetObservation: PromiseObservation = observation,
    ): V => {
      targetObservation.suppressIntrinsicRecovery =
        (targetObservation.suppressIntrinsicRecovery ?? 0) + 1;
      try {
        return callback();
      } finally {
        targetObservation.suppressIntrinsicRecovery -= 1;
      }
    };
    // The transaction owns detached rejection reporting. Prevent the native
    // derived Promise from also surfacing as an unhandledRejection while its
    // shared observation record remains deliberately unhandled. Use the
    // intrinsic directly so this internal sink never counts as caller recovery.
    suppressIntrinsicRecovery(() => {
      void Promise.prototype.then.call(promise, undefined, () => undefined);
    });
    const intrinsicPromiseObservations = new WeakMap<
      Promise<unknown>,
      PromiseObservation
    >();
    const createPromiseSpeciesOwner = (
      parentObservation: PromiseObservation,
    ): PromiseConstructor => {
      const speciesOwner = function transactionObservedPromiseBranch(
        executor: (
          resolve: (value: unknown | PromiseLike<unknown>) => void,
          reject: (reason?: any) => void,
        ) => void,
      ): Promise<unknown> {
        return new Promise(executor);
      } as unknown as PromiseConstructor;
      Object.setPrototypeOf(speciesOwner, Promise);
      Object.defineProperty(speciesOwner, Symbol.species, {
        configurable: true,
        get: () => createIntrinsicDerivedPromise(parentObservation),
      });
      return speciesOwner;
    };
    const createIntrinsicDerivedPromise = (
      parentObservation: PromiseObservation,
    ): PromiseConstructor => {
      class IntrinsicDerivedPromise extends Promise<unknown> {
        readonly #observation: PromiseObservation;

        static get [Symbol.species](): PromiseConstructor {
          return Promise;
        }

        constructor(
          executor: (
            resolve: (value: unknown | PromiseLike<unknown>) => void,
            reject: (reason?: any) => void,
          ) => void,
        ) {
          const suppressed =
            (parentObservation.suppressIntrinsicRecovery ?? 0) > 0;
          const candidateRecovery =
            !suppressed && looksLikeNativePromiseCapabilityExecutor(executor);
          const branch: PromiseObservation = suppressed
            ? parentObservation
            : createStandaloneObservation();
          let finishHandling: () => void = () => {};
          const handling = new Promise<void>((resolveHandling) => {
            finishHandling = resolveHandling;
          });
          super((resolve, reject) => {
            try {
              executor(
                (value) => {
                  if (candidateRecovery) {
                    // Observe the final adoption outcome rather than merely
                    // resolve(): a fulfilled handler can return a rejected
                    // thenable, which must remain a branch-local failure.
                    void new Promise<unknown>((resolveValue) =>
                      resolveValue(value),
                    ).then(
                      () => {
                        branch.observed = true;
                        finishHandling();
                      },
                      (error) => {
                        branch.error = error;
                        if (branch.propagateFailureToParent) {
                          branch.propagateFailureToParent.observed = true;
                        }
                        finishHandling();
                      },
                    );
                  } else {
                    finishHandling();
                  }
                  resolve(value);
                },
                (reason) => {
                  if (candidateRecovery) {
                    branch.error = reason;
                    if (branch.propagateFailureToParent) {
                      branch.propagateFailureToParent.observed = true;
                    }
                  }
                  finishHandling();
                  reject(reason);
                },
              );
            } catch (error) {
              if (candidateRecovery) {
                branch.error = error;
                if (branch.propagateFailureToParent) {
                  branch.propagateFailureToParent.observed = true;
                }
              }
              finishHandling();
              throw error;
            }
          });
          const tracksRecovery =
            candidateRecovery && isConsumedPromiseCapabilityExecutor(executor);
          if (tracksRecovery) {
            const branches =
              parentObservation.branches ?? new Set<PromiseObservation>();
            parentObservation.branches = branches;
            branch.branches = branches;
            branches.add(branch);
            parentObservation.observed = true;
          }
          this.#observation = branch;
          intrinsicPromiseObservations.set(this, branch);
          // Transaction draining owns detached rejection reporting. The sink
          // prevents a process-level unhandledRejection; branch state above
          // still fails the transaction unless a later child handles it.
          void Promise.prototype.then.call(this, undefined, () => undefined);
          if (tracksRecovery) {
            branch.handlers.add(handling);
            void handling.finally(() => branch.handlers.delete(handling));
          }
          // Promise.prototype.then.call() reads the source's constructor and
          // species. Bind that lookup to this branch so every direct intrinsic
          // child gets independent failure/recovery state.
          Object.defineProperty(this, 'constructor', {
            configurable: true,
            value: createPromiseSpeciesOwner(branch),
          });
        }

        // biome-ignore lint/suspicious/noThenProperty: this is an actual Promise subclass preserving the public Promise contract.
        override then<TResult1 = unknown, TResult2 = never>(
          onFulfilled?:
            | ((value: unknown) => TResult1 | PromiseLike<TResult1>)
            | null,
          onRejected?:
            | ((reason: any) => TResult2 | PromiseLike<TResult2>)
            | null,
        ): Promise<TResult1 | TResult2> {
          const branch = this.#observation;
          const transfersToNativePromise = isNativePromiseAssimilation(
            onFulfilled,
            onRejected,
          );
          const adoptionCandidate = transfersToNativePromise
            ? currentAdoptionCandidate()
            : undefined;
          const handleRejected =
            transfersToNativePromise && typeof onRejected === 'function'
              ? (reason: any) => {
                  recordNativePromiseTransfer(branch, adoptionCandidate);
                  return onRejected(reason);
                }
              : onRejected;
          const wasObserved = branch.observed;
          const derived = Promise.prototype.then.call(
            this,
            onFulfilled,
            handleRejected,
          ) as Promise<TResult1 | TResult2>;
          if (transfersToNativePromise) {
            branch.observed = wasObserved;
            const child = intrinsicPromiseObservations.get(derived);
            if (child) child.propagateFailureToParent = branch;
          } else {
            branch.observed = true;
          }
          return derived;
        }

        override catch<TResult = never>(
          onRejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
        ): Promise<unknown | TResult> {
          return this.then(undefined, onRejected);
        }

        override finally(
          onFinally?: (() => void | PromiseLike<void>) | null,
        ): Promise<unknown> {
          if (typeof onFinally !== 'function') {
            return this.then(
              (value) => value,
              (reason) => {
                throw reason;
              },
            );
          }
          return this.then(
            (value) => Promise.resolve(onFinally()).then(() => value),
            (reason) =>
              Promise.resolve(onFinally()).then(() => {
                throw reason;
              }),
          );
        }
      }

      return IntrinsicDerivedPromise as unknown as PromiseConstructor;
    };

    class ObservedPromise extends Promise<U> {
      readonly #observation: PromiseObservation;

      static get [Symbol.species](): PromiseConstructor {
        return createIntrinsicDerivedPromise(observation);
      }

      constructor(
        executor?: (
          resolve: (value: U | PromiseLike<U>) => void,
          reject: (reason?: any) => void,
        ) => void,
      ) {
        super((resolve, reject) => {
          if (executor) executor(resolve, reject);
          else Promise.prototype.then.call(promise, resolve, reject);
        });
        this.#observation = executor
          ? createStandaloneObservation()
          : observation;
        Object.defineProperty(this, 'constructor', {
          configurable: true,
          value: createPromiseSpeciesOwner(this.#observation),
        });
      }

      // biome-ignore lint/suspicious/noThenProperty: this is an actual Promise subclass preserving the public Promise contract.
      override then<TResult1 = U, TResult2 = never>(
        onFulfilled?: ((value: U) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
      ): Promise<TResult1 | TResult2> {
        // Promise assimilation (`await`, `Promise.resolve`, `Promise.all`, and
        // async helper adoption) supplies a pair of native resolving functions.
        // Those functions transfer rejection to a native Promise. The
        // enclosing callback still rejects if an await is not caught; a caught
        // await is therefore valid recovery and must not be rolled back again
        // by detached-operation draining.
        const currentObservation = this.#observation;
        const transfersToNativePromise = isNativePromiseAssimilation(
          onFulfilled,
          onRejected,
        );
        const adoptionCandidate = transfersToNativePromise
          ? currentAdoptionCandidate()
          : undefined;
        const handleRejected =
          transfersToNativePromise && typeof onRejected === 'function'
            ? (reason: any) => {
                recordNativePromiseTransfer(
                  currentObservation,
                  adoptionCandidate,
                );
                return onRejected(reason);
              }
            : onRejected;
        const wasObserved = currentObservation.observed;
        const derived = Promise.prototype.then.call(
          this,
          onFulfilled,
          handleRejected,
        ) as Promise<TResult1 | TResult2>;
        if (transfersToNativePromise) {
          currentObservation.observed = wasObserved;
          const child = intrinsicPromiseObservations.get(derived);
          if (child) child.propagateFailureToParent = currentObservation;
        } else {
          currentObservation.observed = true;
        }
        return derived;
      }

      override catch<TResult = never>(
        onRejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
      ): Promise<U | TResult> {
        return this.then(undefined, onRejected);
      }

      override finally(onFinally?: (() => void) | null): Promise<U> {
        if (typeof onFinally !== 'function') {
          return this.then(
            (value) => value,
            (reason) => {
              throw reason;
            },
          );
        }
        return this.then(
          (value) => Promise.resolve(onFinally()).then(() => value),
          (reason) =>
            Promise.resolve(onFinally()).then(() => {
              throw reason;
            }),
        );
      }
    }

    const observed = new ObservedPromise();
    suppressIntrinsicRecovery(() =>
      Promise.prototype.then.call(observed, undefined, () => undefined),
    );
    return observed;
  };

  return wrap(source);
}

function isRetriableSqliteTransactionError(error: unknown): boolean {
  const formatted = formatDbError(error).toLowerCase();
  return (
    formatted.includes('busy') ||
    formatted.includes('locked') ||
    formatted.includes('database is locked')
  );
}

async function withNullAwareUpsertLock<T>(
  lockKey: string,
  callback: () => Promise<T>,
): Promise<T> {
  const previous = nullAwareUpsertLocks.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = previous.catch(() => {}).then(() => current);

  nullAwareUpsertLocks.set(lockKey, next);
  await previous.catch(() => {});

  try {
    return await callback();
  } finally {
    release();

    if (nullAwareUpsertLocks.get(lockKey) === next) {
      nullAwareUpsertLocks.delete(lockKey);
    }
  }
}

/**
 * Generates a unique identifier for in-memory databases
 * @returns A unique database identifier string
 */
function generateDbId(): string {
  return generateMemoryDbId();
}

/**
 * Creates a LibSQL client using the default client implementation
 * Supports in-memory databases and remote LibSQL URLs
 *
 * @param options - SQLite connection options
 * @returns Promise resolving to a LibSQL client instance
 */
async function createLibSQLClient(
  options: SqliteOptions,
): Promise<SqliteClientLike> {
  const { url = ':memory:', authToken, encryptionKey } = options;

  // LibSQL takes URLs only, so a local path becomes a file URL.
  let libsqlUrl = url;
  const remoteUrl = remoteLibSqlUrl(url);
  if (remoteUrl) {
    libsqlUrl = remoteUrl;
    let parsedRemoteUrl: URL;
    try {
      parsedRemoteUrl = new URL(remoteUrl);
    } catch {
      const safeUrl = redactDatabaseUrl(remoteUrl);
      throw new DatabaseError(`Invalid remote database URL: ${safeUrl}`, {
        url: safeUrl,
      });
    }
    if (!/^(?:https?|libsql):\/\//i.test(remoteUrl) || !parsedRemoteUrl.host) {
      const safeUrl = redactDatabaseUrl(remoteUrl);
      throw new DatabaseError(`Invalid remote database URL: ${safeUrl}`, {
        url: safeUrl,
      });
    }
  }
  if (url !== ':memory:' && !remoteUrl && !url.startsWith('file:')) {
    libsqlUrl = libsqlFileUrl(url);
  }

  try {
    // Use explicit external import to avoid bundling. The package root also
    // loads its WebSocket and HTTP (hrana, `ws`, `node-fetch`) clients, so a
    // local file or in-memory database uses the `sqlite3` subpath, which
    // carries only the embedded engine. Remote URLs need the full client.
    const libsqlClient = remoteUrl
      ? '@libsql/client'
      : '@libsql/client/sqlite3';
    const { createClient } = await import(/* @vite-ignore */ libsqlClient);
    const client = createClient({
      url: libsqlUrl,
      authToken,
      encryptionKey,
    }) as Client;
    if (!remoteUrl && url !== ':memory:') {
      // libsql 0.5.x can leave a failed SQLITE_BUSY statement active even
      // after ROLLBACK. Never reuse that connection or silently reconnect it:
      // reconnecting would lose the caller's TEMP tables and PRAGMA state.
      // Dispose it and require explicit acquisition/reinitialization instead.
      const dispose = client.close.bind(client);
      let invalidated: Error | undefined;
      const guard = async <T>(operation: () => Promise<T>): Promise<T> => {
        if (invalidated) throw invalidated;
        try {
          return await operation();
        } catch (error) {
          if ((error as { code?: string })?.code?.startsWith('SQLITE_BUSY')) {
            dispose();
            invalidated = Object.assign(
              new Error(
                'SQLite connection closed and invalidated after SQLITE_BUSY; acquire a new database, restore connection-local settings, and retry the entire transaction.',
                { cause: error },
              ),
              { code: 'SQLITE_BUSY', connectionInvalidated: true },
            );
            throw invalidated;
          }
          throw error;
        }
      };
      const execute = client.execute.bind(client);
      client.execute = (...args: Parameters<Client['execute']>) =>
        guard(() => execute(...args));
      const transaction = client.transaction.bind(client);
      client.transaction = async (
        ...args: Parameters<Client['transaction']>
      ) => {
        const tx = await guard(() => transaction(...args));
        const execute = tx.execute.bind(tx);
        const commit = tx.commit.bind(tx);
        const close = tx.close.bind(tx);
        const prototype = Object.getPrototypeOf(tx);
        Object.defineProperty(tx, 'closed', {
          get: () =>
            Boolean(invalidated) || Reflect.get(prototype, 'closed', tx),
        });
        tx.close = () => {
          if (!invalidated) close();
        };
        tx.execute = (...args: Parameters<typeof tx.execute>) =>
          guard(() => execute(...args));
        tx.commit = () => guard(commit);
        return tx;
      };
    }
    return client;
  } catch (error) {
    const errorMessage = redactDatabaseUrl(
      error instanceof Error ? error.message : String(error),
    );
    const safeUrl = redactDatabaseUrl(libsqlUrl);

    // Provide helpful error messages for common issues
    if (errorMessage?.includes('URL_SCHEME_NOT_SUPPORTED')) {
      throw new DatabaseError(
        `Unsupported URL scheme. Use ':memory:' for in-memory databases or 'libsql://' for remote LibSQL databases. URL: ${safeUrl}`,
        { url: safeUrl, originalError: errorMessage },
      );
    }

    // Re-throw other errors with context
    throw new DatabaseError(`Failed to create LibSQL client: ${errorMessage}`, {
      url: safeUrl,
      originalError: errorMessage,
    });
  }
}

/** Options for the trusted-parent SQLite file acquisition boundary. */
export interface SecureSqliteFileOptions {
  /**
   * Built-in driver that owns the secure acquisition and exact integer path.
   *
   * @default 'node:sqlite'
   */
  driver: 'node:sqlite';

  /**
   * Assert that the application controls the database parent directory.
   * The adapter verifies current-user ownership, non-writable group/other
   * permissions, current-user/root ancestor ownership, static symlink absence,
   * and no macOS ACL before acquisition.
   */
  custody: 'trusted-parent';

  /**
   * Optional application data root. Defaults to the database's direct parent.
   * Every database parent at or below this root must satisfy the custody check.
   */
  root?: string;

  /**
   * Required on Windows, ignored elsewhere. Node cannot read NTFS ACLs, so the
   * caller supplies the trust policy: the adapter walks the path itself
   * (lexical containment, reparse points, realpath, `nlink === 1`, stable
   * file identity) and calls `verify` with the root-to-parent chain and the
   * leaf (last, when it exists) before and after a missing leaf is created.
   * `verify` must throw or reject to refuse. Without it, Windows fails closed.
   */
  windowsCustody?: SecureSqliteWindowsCustody;
  /**
   * Required on Android and iOS, refused elsewhere. Supply the canonical
   * absolute path of the app's private data directory from the native host.
   * The custody walk starts there. On iOS use a private directory created
   * under the app's Application Support directory.
   */
  appPrivateRoot?: string;
}

/**
 * Configuration options for SQLite database connections
 */
export interface SqliteOptions extends DatabaseOptions {
  /**
   * Connection URL for SQLite database
   * Supported schemes:
   * - ':memory:' for in-memory databases
   * - 'file:path/to/database.db' for local file databases
   * - 'libsql://...' for remote LibSQL/Turso databases
   */
  url?: string;

  /**
   * Authentication token for Turso/LibSQL remote connections
   */
  authToken?: string;

  /**
   * Encryption key for encrypted SQLite databases (LibSQL feature)
   */
  encryptionKey?: string;

  /**
   * Unique identifier for in-memory databases to enable connection sharing
   * Calls using the same dbid and the same LibSQL/native adapter path receive
   * the same database connection instance. `clearCache` evicts both paths.
   *
   * Auto-generated for :memory: databases if not provided.
   */
  dbid?: string;

  /**
   * Optional native SQLite capabilities for local development and testing.
   *
   * When any capability is enabled, the adapter uses the internal native
   * SQLite implementation instead of the LibSQL client path. Native
   * capabilities are only supported for local SQLite databases.
   */
  capabilities?: SqliteCapabilitiesOptions;

  /**
   * Require trusted-parent acquisition for a local file-backed database.
   *
   * This requires an explicit `trusted-parent` custody assertion, verifies the
   * application data root/parent chain and rejects static symlinks before the
   * built-in `node:sqlite` driver opens the file. Other principals cannot
   * replace a path under the custodied parent. It does not claim protection
   * from a hostile same-account process, which can directly replace or rewrite
   * an unencrypted user-owned database.
   *
   * Existing pathname behavior is unchanged when omitted or false.
   */
  secureFile?: boolean | SecureSqliteFileOptions;

  /**
   * How long a queued transaction waits for the connection, in milliseconds.
   *
   * Applies to the single-connection adapters — SQLite (both the LibSQL and
   * native paths), DuckDB and JSON. Those drive one connection, so transactions
   * run one at a time and an overlapping `transaction()` waits its turn.
   * PostgreSQL pools and ignores this.
   *
   * The clock starts when the call queues, not when the connection frees, so
   * this bounds the total wait rather than any single transaction: raise it for
   * workloads with long transactions *or* with sustained bursts on one
   * connection. Must be positive and finite.
   *
   * Read once, when the connection is created. Adapters that cache connections
   * hand a later `getDatabase()` for the same database the existing one, which
   * keeps the timeout the first caller asked for.
   *
   * @default 30000
   */
  transactionQueueTimeout?: number;

  /**
   * Schema definitions for tables.
   * Accepts a record or a lazy function (see SchemasOption).
   *
   * When provided, these schemas will be used for table creation.
   * Accepts a lazy function to defer schema building until needed.
   */
  schemas?: import('./shared/types').SchemasOption;
}

function hasNativeSqliteCapabilities(options: SqliteOptions): boolean {
  return Boolean(
    options.capabilities?.notifications || options.capabilities?.vector,
  );
}

/**
 * Creates tables from provided schema definitions
 *
 * @param client - LibSQL client
 * @param schemas - Schema definitions to create
 */
async function createTablesFromSchemas(
  client: any,
  schemas: Record<string, import('./shared/types').SchemaProvider>,
): Promise<void> {
  for (const [tableName, schema] of Object.entries(schemas)) {
    try {
      // Check if table already exists
      const result = await client.execute({
        sql: `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
        args: [tableName],
      });

      if (result.rows.length > 0) {
        console.log(`[sqlite] Table ${tableName} already exists, skipping`);
        continue;
      }

      console.log(`[sqlite] Creating table ${tableName} from provided schema`);

      // Create table from DDL
      await client.execute(schema.ddl);

      // Create indexes
      if (schema.indexes && schema.indexes.length > 0) {
        for (const indexSQL of schema.indexes) {
          try {
            await client.execute(indexSQL);
          } catch (error) {
            console.warn(
              `[sqlite] Failed to create index for ${tableName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      // Create triggers (if supported)
      if (schema.triggers && schema.triggers.length > 0) {
        for (const triggerSQL of schema.triggers) {
          try {
            await client.execute(triggerSQL);
          } catch (error) {
            console.warn(
              `[sqlite] Failed to create trigger for ${tableName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    } catch (error) {
      console.error(
        `[sqlite] Error creating table ${tableName}:`,
        error instanceof Error ? error.message : String(error),
      );
      console.error(`[sqlite] DDL was:`, `${schema.ddl?.substring(0, 200)}...`);
      throw new DatabaseError(
        `Failed to create table ${tableName} from schema: ${error instanceof Error ? error.message : String(error)}`,
        {
          tableName,
          schema,
          originalError: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}

/**
 * Creates a SQLite database adapter
 *
 * @param options - SQLite connection options
 * @returns Database interface for SQLite
 */
export async function getDatabase(
  options: SqliteOptions = {},
): Promise<DatabaseInterface> {
  refuseUnusedClientOption(options, 'sqlite');
  validateDatabaseCacheOptions(options);
  const url = options.url || ':memory:';

  // Auto-generate dbid for :memory: databases if not provided
  // Mutate options object to ensure child objects reuse the same connection
  if (url === ':memory:' && !options.dbid && options.cache !== false) {
    options.dbid = generateDbId();
  }

  if (options.secureFile) {
    if (options.secureFile === true) {
      throw new DatabaseError(
        'Secure SQLite acquisition requires an explicit trusted-parent custody contract',
        {
          hint: "Use secureFile: { driver: 'node:sqlite', custody: 'trusted-parent' } after placing the database beneath a current-user-owned parent with no group/world write permission.",
        },
      );
    }
    const secureOptions = options.secureFile;
    if (secureOptions.driver !== 'node:sqlite') {
      throw new DatabaseError(
        `Unsupported secure SQLite driver: ${String(secureOptions.driver)}`,
        {
          hint: "Use secureFile: { driver: 'node:sqlite', custody: 'trusted-parent' }.",
        },
      );
    }
    if (secureOptions.custody !== 'trusted-parent') {
      throw new DatabaseError(
        'Secure SQLite acquisition requires trusted-parent custody',
        {
          hint: "Set custody: 'trusted-parent' only when the application controls the database parent directory.",
        },
      );
    }
    if (options.authToken || options.encryptionKey) {
      throw new DatabaseError(
        'Secure SQLite acquisition does not support LibSQL authentication or encryption options',
        {
          hint: 'Remove authToken/encryptionKey for a local secure file, or disable secureFile to use LibSQL features.',
        },
      );
    }
    if (hasNativeSqliteCapabilities(options)) {
      throw new DatabaseError(
        'Secure SQLite acquisition cannot be combined with native SQLite capabilities',
        {
          hint: 'Use either secureFile custody or optional native capabilities for a connection, not both.',
        },
      );
    }

    requireAppPrivateRoot(secureOptions, process.platform);
    // One copy for the checks and for `reopenOptions()`, so a caller changing
    // its object while the file opens cannot make the two disagree.
    const secureFile = {
      driver: secureOptions.driver,
      custody: secureOptions.custody,
      root: secureOptions.root,
      windowsCustody: secureOptions.windowsCustody,
      appPrivateRoot: secureOptions.appPrivateRoot,
    };
    // On mobile a cached connection is only shared for the same request; a
    // `dbid` alone would skip the checks for a new one. The strings are compared
    // as given, since two spellings of one path may not both be accepted.
    const identity = usesAppPrivateRoot(process.platform)
      ? JSON.stringify([
          process.platform,
          process.cwd(),
          url,
          secureFile.root,
          secureFile.appPrivateRoot,
        ])
      : undefined;
    return getCachedSqliteDatabase(
      'secure',
      options,
      () =>
        createDatabase({ ...options, secureFile }, url, 'node-sqlite', () =>
          createSecureSqliteClient(url, {
            custody: secureFile.custody,
            root: secureFile.root,
            windowsCustody: secureFile.windowsCustody,
            appPrivateRoot: secureFile.appPrivateRoot,
          }),
        ),
      identity,
    );
  }

  if (hasNativeSqliteCapabilities(options)) {
    const sqliteNative = await import('./sqlite-native.js');
    return sqliteNative.getNativeSqliteDatabase(options);
  }

  return getCachedSqliteDatabase('libsql', options, () =>
    createDatabase(options, url, 'libsql'),
  );
}

async function createDatabase(
  options: SqliteOptions,
  url: string,
  engine: 'node-sqlite' | 'libsql',
  clientFactory: () => Promise<SqliteClientLike> = () =>
    createLibSQLClient(options),
): Promise<DatabaseInterface> {
  return (async () => {
    // One lock per connection. Nothing else in this closure escapes to another
    // caller, and `getDatabase` hands cached callers this same closure, so
    // "created here" and "per connection" are the same scope.
    const connectionLock = createTransactionLock(
      'sqlite',
      options.transactionQueueTimeout,
    );
    // Validate queue configuration before a secure client can create or open
    // its file. Invalid configuration must not leave an acquired resource.
    const client = await clientFactory();
    const reopenOptions = createSqliteReopenOptions(engine, options, url);
    const remote = remoteLibSqlUrl(url) !== undefined;
    const reservesTransaction =
      remote || client.transactionReservation === 'exclusive';
    const provenance = createHandleProvenance({
      engine,
      // A reserved root waits for (or refuses inside) an open transaction;
      // a local libsql root shares the one connection with it.
      rootReads: reservesTransaction ? 'serialized' : 'shared',
    });
    const prepareStatement = (statement: InStatement | [string, InArgs?]) => {
      const normalized =
        remote && Array.isArray(statement)
          ? { sql: statement[0], args: statement[1] }
          : statement;
      const managed = prepareManagedStatement(normalized);
      return remote ? prepareRemoteStatement(managed) : managed;
    };
    const withExecuteArgs = (statement: InStatement, args?: InArgs) =>
      remote && typeof statement === 'string' && args !== undefined
        ? { sql: statement, args }
        : statement;
    // sqld has already rolled back a timed-out transaction, so its cleanup
    // error adds no information and must not replace the callback failure.
    const alreadyRolledBack = (error: unknown) =>
      remote &&
      (error as { code?: unknown } | undefined)?.code === 'TRANSACTION_TIMEOUT';
    const acquireTransaction =
      async (): Promise<SqliteTransactionClientLike> => {
        if (!remote) return client.transaction('write');
        const tx = await (client as Client).transaction('write');
        try {
          return await guardRemoteTransaction(tx);
        } catch (error) {
          tx.close();
          throw error;
        }
      };

    const executorContext = new AsyncLocalStorage<SqliteExecutor>();
    const transactionCallbackContext = new AsyncLocalStorage<boolean>();
    const currentExecutor = (): SqliteExecutor =>
      executorContext.getStore() ?? client;

    // Initialize tables from provided schemas (resolves lazy function if needed)
    const resolvedSchemas = resolveSchemas(options.schemas);
    if (resolvedSchemas && Object.keys(resolvedSchemas).length > 0) {
      try {
        await createTablesFromSchemas(client, resolvedSchemas);
      } catch (error) {
        try {
          await client.close();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'LibSQL schema initialization and cleanup failed',
          );
        }
        throw error;
      }
    }
    // Tracked only once initialization has succeeded, so a failed open leaves
    // no entry behind to raise a false engine-mix warning later.
    const releaseFile = trackSqliteFile(url, engine);

    /**
     * Serializes a value for SQLite storage
     * Converts objects and arrays to JSON strings
     * Converts Dates to ISO strings
     * Passes through primitives unchanged
     */
    const serializeValue = (value: any): any => {
      if (value === null || value === undefined) {
        return value;
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (typeof value === 'object') {
        return JSON.stringify(value);
      }
      return value;
    };

    /**
     * Serializes all values in an object
     */
    const serializeRecord = (
      record: Record<string, any>,
    ): Record<string, any> => {
      const serialized: Record<string, any> = {};
      for (const [key, value] of Object.entries(record)) {
        // Skip undefined values - they cannot be passed to the database
        if (value === undefined) {
          continue;
        }
        serialized[key] = serializeValue(value);
      }
      return serialized;
    };

    const hasNullConflictValue = (
      conflictColumns: string[],
      data: Record<string, any>,
    ): boolean => conflictColumns.some((col) => data[col] === null);

    const buildNullAwareUpsertLockKey = (
      table: string,
      conflictColumns: string[],
    ): string => {
      // SQLite equality is schema-affinity dependent: an INTEGER column can
      // treat 1, 1n, true, and the string "1" as the same conflict value. A
      // value-derived key cannot reproduce that without loading the schema.
      // Serialize all null-aware attempts for one logical constraint instead.
      const material = JSON.stringify({
        url,
        table: table.toLowerCase(),
        // SQLite accepts equivalent composite conflict targets in either
        // column order. Canonicalize that caller-provided order so every
        // spelling of one logical constraint shares the same lock.
        conflicts: [
          ...new Set(conflictColumns.map((column) => column.toLowerCase())),
        ].sort(),
      });
      return `sqlite-null-aware:${createHash('sha256').update(material).digest('hex')}`;
    };

    const validateUpsertConflictColumns = (
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
    ): void => {
      const missingColumns = conflictColumns.filter(
        (col) => !(col in serializedData),
      );

      if (missingColumns.length > 0) {
        throw new DatabaseError('Conflict columns missing from data', {
          table,
          conflictColumns,
          missingColumns,
          availableColumns: Object.keys(serializedData),
          hint: 'All columns specified in ON CONFLICT must be present in the data being inserted. Undefined values are filtered out during serialization - consider using null or an empty string instead.',
        });
      }
    };

    const executeStandardUpsert = async (
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
    ): Promise<QueryResult> => {
      const keys = Object.keys(serializedData);
      const values = Object.values(serializedData);
      const placeholders = keys.map(() => '?').join(', ');
      const updateSet = keys
        .map(
          (key) =>
            `${quoteSqliteColumnName(key)} = excluded.${quoteSqliteColumnName(key)}`,
        )
        .join(', ');
      const conflict = conflictColumns.map(quoteSqliteColumnName).join(', ');
      const sql = `INSERT INTO ${table} (${keys.map((key) => quoteSqliteColumnName(key)).join(', ')}) VALUES (${placeholders}) ON CONFLICT(${conflict}) DO UPDATE SET ${updateSet}`;

      const result = await currentExecutor().execute({ sql, args: values });
      return { operation: 'upsert', affected: result.rowsAffected };
    };

    const executeNullAwareUpsertAttempt = async (
      executor: SqliteExecutor,
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
    ): Promise<QueryResult> => {
      const keys = Object.keys(serializedData);
      const values = Object.values(serializedData);
      const updateSet = keys
        .map((key) => `${quoteSqliteColumnName(key)} = ?`)
        .join(', ');
      const whereClause = conflictColumns
        .map((col) => `${quoteSqliteColumnName(col)} IS ?`)
        .join(' AND ');
      const whereValues = conflictColumns.map((col) => serializedData[col]);

      const updateSql = `UPDATE ${table} SET ${updateSet} WHERE ${whereClause}`;
      const updateResult = await executor.execute({
        sql: updateSql,
        args: [...values, ...whereValues],
      });

      if ((updateResult.rowsAffected ?? 0) > 0) {
        return { operation: 'upsert', affected: updateResult.rowsAffected };
      }

      const placeholders = keys.map(() => '?').join(', ');
      const insertSql = `INSERT INTO ${table} (${keys.map((key) => quoteSqliteColumnName(key)).join(', ')}) VALUES (${placeholders})`;
      const insertResult = await executor.execute({
        sql: insertSql,
        args: values,
      });

      return { operation: 'upsert', affected: insertResult.rowsAffected };
    };

    const executeNullAwareUpsertWithRetry = async (
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
      lockKey: string,
    ): Promise<QueryResult> => {
      if (url === ':memory:') {
        return withNullAwareUpsertLock(lockKey, () =>
          executeNullAwareUpsertAttempt(
            client,
            table,
            conflictColumns,
            serializedData,
          ),
        );
      }

      let lastError: unknown;

      for (
        let attempt = 0;
        attempt < NULL_AWARE_UPSERT_MAX_ATTEMPTS;
        attempt++
      ) {
        let transaction: SqliteTransactionClientLike | undefined;

        // This opens a transaction on the shared connection like any other, so
        // it takes the same lock — otherwise a null-aware upsert overlapping a
        // `transaction()` call reintroduces exactly the corruption the lock
        // exists to prevent. Acquired per attempt so the retry backoff below
        // waits without holding the connection.
        const releaseConnection = await connectionLock.acquire();
        try {
          return await withNullAwareUpsertLock(lockKey, async () => {
            transaction = await client.transaction('write');

            const result = await executeNullAwareUpsertAttempt(
              transaction,
              table,
              conflictColumns,
              serializedData,
            );

            await transaction.commit();
            return result;
          });
        } catch (error) {
          lastError = error;

          if (transaction && !transaction.closed) {
            try {
              await transaction.rollback();
            } catch (rollbackError) {
              lastError = combineTransactionFailures(lastError, rollbackError);
            }
          }
        } finally {
          transaction?.close();
          releaseConnection();
        }

        if (
          lastError &&
          attempt < NULL_AWARE_UPSERT_MAX_ATTEMPTS - 1 &&
          isRetriableSqliteTransactionError(lastError)
        ) {
          await delay(NULL_AWARE_UPSERT_BASE_DELAY_MS * 2 ** attempt);
          continue;
        }

        break;
      }

      throw lastError;
    };

    /**
     * Rejects hostile table/column identifiers before an upsert builds SQL.
     *
     * Called from the public entry points rather than from `executeUpsert`, so
     * the failure reaches the caller naming the bad identifier instead of being
     * flattened into the wrapper's generic "Failed to upsert record into table".
     *
     * Validates the keys of the already-serialized snapshot — the exact array
     * the executors interpolate — not a fresh enumeration of the caller's
     * `data`. Enumerating `data` again could disagree with the snapshot if it is
     * a Proxy whose `ownKeys` trap returns different keys on successive reads.
     */
    const validateUpsertIdentifiers = (
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
    ): void => {
      validateTableName(table);
      validateColumnNames([...conflictColumns, ...Object.keys(serializedData)]);
    };

    const executeUpsert = async (
      table: string,
      conflictColumns: string[],
      serializedData: Record<string, any>,
      options: UpsertOptions | undefined,
      acquireTransaction: boolean,
    ): Promise<QueryResult> => {
      validateUpsertConflictColumns(table, conflictColumns, serializedData);

      if (
        options?.nullsDistinct ||
        !hasNullConflictValue(conflictColumns, serializedData)
      ) {
        return executeStandardUpsert(table, conflictColumns, serializedData);
      }

      if (!acquireTransaction) {
        const executor = currentExecutor();
        return withNullAwareUpsertLock(
          buildNullAwareUpsertLockKey(table, conflictColumns),
          () =>
            executeNullAwareUpsertAttempt(
              executor,
              table,
              conflictColumns,
              serializedData,
            ),
        );
      }

      return executeNullAwareUpsertWithRetry(
        table,
        conflictColumns,
        serializedData,
        buildNullAwareUpsertLockKey(table, conflictColumns),
      );
    };

    /**
     * Inserts one or more records into a table
     *
     * @param table - Table name
     * @param data - Single record or array of records to insert
     * @returns Promise resolving to operation result
     * @throws Error if the insert operation fails
     */
    const insert = async (
      table: string,
      data: Record<string, any> | Record<string, any>[],
    ): Promise<QueryResult> => {
      validateTableName(table);
      let sql: string;
      let values: any[];

      if (Array.isArray(data)) {
        if (data.length === 0) {
          return { operation: 'insert', affected: 0 };
        }
        // Serialize all records in the array
        const serializedRecords: Array<Record<string, any>> = data.map(
          (record) => serializeRecord(record),
        );
        const keys = resolveInsertColumns(table, serializedRecords);
        validateColumnNames(keys);
        const placeholders = serializedRecords
          .map(() => `(${keys.map(() => '?').join(', ')})`)
          .join(', ');
        sql = `INSERT INTO ${table} (${keys.map((key) => quoteSqliteColumnName(key)).join(', ')}) VALUES ${placeholders}`;
        // Project through `keys` rather than each record's own key order, so a
        // record whose keys were inserted in a different order still binds each
        // value to its own column.
        values = serializedRecords.flatMap((record) =>
          keys.map((key) => record[key]),
        );
      } else {
        // Serialize the single record
        const serializedData = serializeRecord(data);
        const keys = Object.keys(serializedData);
        validateColumnNames(keys);
        const placeholders = keys.map(() => '?').join(', ');
        sql = `INSERT INTO ${table} (${keys.map((key) => quoteSqliteColumnName(key)).join(', ')}) VALUES (${placeholders})`;
        values = Object.values(serializedData);
      }
      try {
        const result = await currentExecutor().execute({
          sql: sql,
          args: values,
        });
        return { operation: 'insert', affected: result.rowsAffected };
      } catch (e) {
        throw new DatabaseError('Failed to insert records into table', {
          table,
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Retrieves a single record matching the where criteria
     *
     * @param table - Table name
     * @param where - Criteria to match records
     * @returns Promise resolving to matching record or null if not found
     * @throws Error if the query fails
     */
    const get = async (
      table: string,
      where: Record<string, any>,
    ): Promise<Record<string, any> | null> => {
      validateTableName(table);
      const { sql: whereClause, values } = buildWhere(where, 1, 'sqlite');
      if (!whereClause) {
        throw new DatabaseError(
          'GET requires at least one WHERE condition to prevent returning an arbitrary record',
          { table },
        );
      }

      const sql = `SELECT * FROM ${table} ${whereClause}`;
      try {
        const result = await currentExecutor().execute({
          sql: sql,
          args: values,
        });
        return result.rows[0] || null;
      } catch (e) {
        throw new DatabaseError('Failed to retrieve record from table', {
          table,
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Retrieves multiple records matching the where criteria
     *
     * @param table - Table name
     * @param where - Criteria to match records
     * @returns Promise resolving to array of matching records
     * @throws Error if the query fails
     */
    const list = async (
      table: string,
      where: Record<string, any>,
    ): Promise<Record<string, any>[]> => {
      validateTableName(table);
      const { sql: whereClause, values } = buildWhere(where, 1, 'sqlite');
      const sql = `SELECT * FROM ${table} ${whereClause}`;
      try {
        const result = await currentExecutor().execute({ sql, args: values });
        return result.rows;
      } catch (e) {
        throw new DatabaseError('Failed to list records from table', {
          table,
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Updates records matching the where criteria
     *
     * @param table - Table name
     * @param where - Criteria to match records to update
     * @param data - New data to set
     * @returns Promise resolving to operation result
     * @throws Error if the update operation fails
     */
    const update = async (
      table: string,
      where: Record<string, any>,
      data: Record<string, any>,
    ): Promise<QueryResult> => {
      validateTableName(table);
      // Serialize the data to update
      const serializedData = serializeRecord(data);
      const keys = Object.keys(serializedData);
      validateColumnNames(keys);
      const values = Object.values(serializedData);
      const setClause = keys
        .map((key, i) => `${quoteSqliteColumnName(key)} = $${i + 1}`)
        .join(', ');
      const { sql: whereClause, values: whereValues } = buildWhere(
        where,
        values.length + 1,
        'sqlite',
      );
      if (!whereClause) {
        throw new DatabaseError(
          'UPDATE requires at least one WHERE condition to prevent accidental update of all records',
          { table },
        );
      }

      const sql = `UPDATE ${table} SET ${setClause} ${whereClause}`;
      try {
        const result = await currentExecutor().execute({
          sql,
          args: [...values, ...whereValues],
        });
        return { operation: 'update', affected: result.rowsAffected };
      } catch (e) {
        throw new DatabaseError('Failed to update records in table', {
          table,
          sql,
          values: [...values, ...whereValues],
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Inserts a record or updates it if it already exists (UPSERT)
     *
     * @param table - Table name
     * @param conflictColumns - Columns that define the uniqueness constraint
     * @param data - Data to insert or update
     * @returns Promise resolving to operation result
     * @throws Error if the upsert operation fails
     */
    const upsert = async (
      table: string,
      conflictColumns: string[],
      data: Record<string, any>,
      options?: UpsertOptions,
    ): Promise<QueryResult> => {
      // Snapshot the record and the conflict columns once and thread both
      // through validation and SQL, so neither a hostile record nor a hostile
      // conflict-column array can present different identifiers to each.
      const serializedData = serializeRecord(data);
      const conflictCols = [...conflictColumns];
      validateUpsertIdentifiers(table, conflictCols, serializedData);
      try {
        return await executeUpsert(
          table,
          conflictCols,
          serializedData,
          options,
          true,
        );
      } catch (e) {
        if (
          e instanceof DatabaseError &&
          e.message === 'Conflict columns missing from data'
        ) {
          throw e;
        }

        throw new DatabaseError('Failed to upsert record into table', {
          table,
          values: data,
          conflictColumns,
          originalError: formatDbError(e),
        });
      }
    };

    // Names nested savepoints. Only ever appended to an identifier the adapter
    // generates, never caller input.
    let savepointSequence = 0;

    const upsertInCurrentTransaction = async (
      table: string,
      conflictColumns: string[],
      data: Record<string, any>,
      options?: UpsertOptions,
    ): Promise<QueryResult> => {
      // Snapshot the record and the conflict columns once and thread both
      // through validation and SQL, so neither a hostile record nor a hostile
      // conflict-column array can present different identifiers to each.
      const serializedData = serializeRecord(data);
      const conflictCols = [...conflictColumns];
      validateUpsertIdentifiers(table, conflictCols, serializedData);
      try {
        return await executeUpsert(
          table,
          conflictCols,
          serializedData,
          options,
          false,
        );
      } catch (e) {
        if (
          e instanceof DatabaseError &&
          e.message === 'Conflict columns missing from data'
        ) {
          throw e;
        }

        throw new DatabaseError('Failed to upsert record into table', {
          table,
          values: data,
          conflictColumns,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Gets a record matching the where criteria or inserts it if not found
     *
     * @param table - Table name
     * @param where - Criteria to match existing record
     * @param data - Data to insert if no record found
     * @returns Promise resolving to the record (either retrieved or newly inserted)
     * @throws Error if the operation fails or if the record cannot be retrieved after insert
     */
    const getOrInsert = async (
      table: string,
      where: Record<string, any>,
      data: Record<string, any>,
    ): Promise<Record<string, any>> => {
      const result = await get(table, where);
      if (result) return result;
      await insert(table, data);

      const inserted = await get(table, where);
      if (!inserted) {
        throw new DatabaseError('Failed to insert and retrieve record', {
          table,
          where: describeWhere(where),
          data,
        });
      }
      return inserted;
    };

    /**
     * Deletes records from a table matching the where criteria
     *
     * @param table - Table name
     * @param where - Criteria to match records for deletion
     * @returns Promise resolving to operation result with count of deleted rows
     * @throws Error if the delete operation fails
     */
    const deleteRecords = async (
      table: string,
      where: Record<string, any>,
    ): Promise<QueryResult> => {
      validateTableName(table);

      const keys = Object.keys(where);
      if (keys.length === 0) {
        throw new DatabaseError(
          'DELETE requires at least one WHERE condition to prevent accidental deletion of all records',
          { table },
        );
      }

      const { sql: whereClause, values } = buildWhere(where, 1, 'sqlite');

      try {
        await currentExecutor().execute({
          sql: `DELETE FROM ${table} ${whereClause}`,
          args: values,
        });

        // SQLite doesn't reliably return affected rows, so we can't provide an exact count
        return { operation: 'delete', affected: 1 };
      } catch (e) {
        throw new DatabaseError('Failed to delete records from table', {
          table,
          where: describeWhere(where),
          originalError: e,
        });
      }
    };

    /**
     * Counts records in a table matching the where criteria
     *
     * @param table - Table name
     * @param where - Criteria to match records (optional, counts all if omitted)
     * @returns Promise resolving to count of matching records
     * @throws Error if the count operation fails
     */
    const count = async (
      table: string,
      where?: Record<string, any>,
    ): Promise<number> => {
      validateTableName(table);

      try {
        if (!where || Object.keys(where).length === 0) {
          // Count all records. Built as a plain string rather than through the
          // `pluck` tagged template, which would bind the table name as a
          // parameter and emit `SELECT COUNT(*) FROM ?`. Interpolating the
          // identifier is safe because validateTableName ran above.
          const result = await currentExecutor().execute({
            sql: `SELECT COUNT(*) as count FROM ${table}`,
            args: [],
          });
          return toSafeSqliteCount(result.rows[0]?.count);
        }

        // Count with conditions
        const { sql: whereClause, values } = buildWhere(where, 1, 'sqlite');

        const result = await currentExecutor().execute({
          sql: `SELECT COUNT(*) as count FROM ${table} ${whereClause}`,
          args: values,
        });

        return toSafeSqliteCount(result.rows[0]?.count);
      } catch (e) {
        if (e instanceof DatabaseError) throw e;
        throw new DatabaseError('Failed to count records in table', {
          table,
          where: describeWhere(where),
          originalError: e,
        });
      }
    };

    /**
     * Checks if a table exists in the database
     *
     * @param tableName - Name of the table to check
     * @returns Promise resolving to boolean indicating if the table exists
     */
    const tableExists = async (tableName: string): Promise<boolean> => {
      const tableExists =
        !!(await pluck`SELECT name FROM sqlite_master WHERE type='table' AND name=${tableName}`);
      return tableExists;
    };

    /**
     * Synchronizes database schema with provided SQL DDL
     * Creates tables if they don't exist and adds missing columns
     *
     * @param schema - SQL schema definition with CREATE TABLE statements
     * @returns Promise that resolves when schema is synchronized
     */
    const syncSchema = async (schema: string): Promise<void> => {
      console.log(
        '[sqlite.syncSchema] Starting schema sync for dbid:',
        options.dbid,
      );
      console.log('[sqlite.syncSchema] Schema length:', schema.length, 'chars');

      // List of SQL reserved keywords that need to stay quoted
      const reservedKeywords = new Set([
        'references',
        'order',
        'group',
        'table',
        'index',
        'select',
        'from',
        'where',
        'join',
        'left',
        'right',
        'inner',
        'outer',
        'on',
        'as',
        'and',
        'or',
        'not',
        'like',
        'in',
        'between',
        'case',
        'when',
        'then',
        'else',
        'end',
        'union',
        'distinct',
        'having',
        'limit',
        'offset',
        'default',
        'check',
        'unique',
        'primary',
        'foreign',
        'key',
        'constraint',
        'cascade',
      ]);

      // Normalize whitespace and simplify CAST expressions
      let normalizedSchema = schema
        .replace(/\s+/g, ' ') // Replace multiple whitespace with single space
        .replace(/DEFAULT CAST\(([^)]+)\s+AS\s+\w+\)/gi, 'DEFAULT $1') // Simplify CAST in DEFAULT clauses
        .trim();

      // Remove quotes around identifiers EXCEPT for reserved keywords
      normalizedSchema = normalizedSchema.replace(
        /"(\w+)"/g,
        (match, identifier) => {
          return reservedKeywords.has(identifier.toLowerCase())
            ? match
            : identifier;
        },
      );

      console.log('[sqlite.syncSchema] Normalized schema:', normalizedSchema);

      // Split into individual commands
      const commands = normalizedSchema
        .split(';')
        .map((cmd) => cmd.trim())
        .filter((cmd) => cmd.length > 0);

      console.log(
        '[sqlite.syncSchema] Found',
        commands.length,
        'commands to process',
      );

      // Execute each command
      for (const command of commands) {
        try {
          console.log(
            '[sqlite.syncSchema] Executing:',
            `${command.substring(0, 50)}...`,
          );
          await currentExecutor().execute(command);
          console.log('[sqlite.syncSchema] Successfully executed command');
        } catch (error) {
          console.error(
            '[sqlite.syncSchema] Failed to execute command:',
            command,
          );
          console.error('[sqlite.syncSchema] Error:', error);
          throw error;
        }
      }
    };

    /**
     * Coordinates nested savepoints for one enclosing transaction.
     *
     * SQLite permits nesting, but releasing an earlier sibling savepoint while
     * a later sibling is open destroys the later savepoint. Each scope owns a
     * child queue; the root drain also keeps un-awaited accepted children alive
     * until the enclosing commit or rollback.
     */
    type NestedTransaction = (<T>(
      callback: (tx: DatabaseInterface) => Promise<T>,
    ) => Promise<T>) & {
      drain: () => Promise<void>;
      runOperation: <T>(operation: () => Promise<T>) => Promise<T>;
      runNested: <T>(
        callback: (tx: DatabaseInterface) => Promise<T>,
      ) => Promise<T>;
    };

    type TransactionOperationRunner = <T>(
      operation: () => Promise<T>,
    ) => Promise<T>;

    type NestedTransactionRunner = <T>(
      callback: (tx: DatabaseInterface) => Promise<T>,
    ) => Promise<T>;

    interface TransactionScope {
      database: DatabaseInterface;
      sealAndDrain: () => Promise<void>;
    }

    const createNestedTransaction = (
      transactionClient: SqliteExecutor,
    ): NestedTransaction => {
      interface NestedScope {
        accepting: boolean;
        tail: Promise<void>;
        children: Set<PromiseObservation & { error?: unknown }>;
      }
      const scopeContext = new AsyncLocalStorage<NestedScope>();
      const rootScope: NestedScope = {
        accepting: true,
        tail: Promise.resolve(),
        children: new Set(),
      };

      const enqueueInScope = <T>(
        scope: NestedScope,
        operation: () => Promise<T>,
      ): Promise<T> => {
        if (!scope.accepting) {
          return Promise.reject(
            new DatabaseError('Nested transaction scope is ending', {}),
          );
        }
        const current = scope.tail.then(operation);
        scope.tail = current.then(
          () => undefined,
          () => undefined,
        );
        return current;
      };

      const assertBoundScope = (scope: NestedScope): void => {
        const ambientScope = scopeContext.getStore();
        if (ambientScope && ambientScope !== scope) {
          throw new DatabaseError(
            'A parent transaction handle cannot run inside a nested transaction callback',
            {
              hint: 'Use the nested callback transaction handle, or wait for the nested transaction to settle before using its parent handle.',
            },
          );
        }
      };

      const runBoundOperation = <T>(
        scope: NestedScope,
        operation: () => Promise<T>,
      ): Promise<T> => {
        try {
          assertBoundScope(scope);
          return enqueueInScope(scope, operation);
        } catch (error) {
          return Promise.reject(error);
        }
      };

      const drainNestedScope = async (scope: NestedScope): Promise<void> => {
        await scope.tail;
        while (
          expandPromiseObservations(scope.children).some(
            (child) => child.handlers.size > 0,
          )
        ) {
          await Promise.all(
            expandPromiseObservations(scope.children).flatMap((child) => [
              ...child.handlers,
            ]),
          );
        }
        await settleNativePromiseTransfers(scope.children);
        const failures = expandPromiseObservations(scope.children)
          .filter((child) => !child.observed && 'error' in child)
          .map((child) => child.error);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            'Accepted nested transactions failed',
          );
        }
      };

      const runScope = async <T>(
        scope: NestedScope,
        callback: (tx: DatabaseInterface) => Promise<T>,
      ): Promise<T> => {
        savepointSequence += 1;
        const name = `hv_sp_${savepointSequence}`;
        await transactionClient.execute({
          sql: `SAVEPOINT ${name}`,
          args: [],
        });
        const callbackScope = createTransactionScope(
          transactionClient,
          nestedTransaction,
          'savepoint',
          (operation) => runBoundOperation(scope, operation),
          (nestedCallback) => {
            try {
              assertBoundScope(scope);
              return startNested(scope, nestedCallback);
            } catch (error) {
              return Promise.reject(error);
            }
          },
        );
        const drainScope = async (): Promise<void> => {
          await callbackScope.sealAndDrain();
          // A rejected sibling must not let a later queued savepoint outlive
          // this scope.
          await drainNestedScope(scope);
        };
        try {
          const result = await callback(callbackScope.database);
          scope.accepting = false;
          await drainScope();
          await transactionClient.execute({
            sql: `RELEASE SAVEPOINT ${name}`,
            args: [],
          });
          return result;
        } catch (error) {
          scope.accepting = false;
          let failure = error;
          try {
            await drainScope();
          } catch (drainError) {
            if (drainError !== error) {
              failure = combineTransactionFailures(error, drainError);
            }
          }
          if (!remote || !transactionClient.closed) {
            try {
              await transactionClient.execute({
                sql: `ROLLBACK TO SAVEPOINT ${name}`,
                args: [],
              });
              await transactionClient.execute({
                sql: `RELEASE SAVEPOINT ${name}`,
                args: [],
              });
            } catch (teardownError) {
              if (
                teardownError !== failure &&
                !alreadyRolledBack(teardownError)
              ) {
                failure = combineTransactionFailures(failure, teardownError);
              }
            }
          }
          throw failure;
        }
      };

      const startNested = <T>(
        parentScope: NestedScope,
        callback: (tx: DatabaseInterface) => Promise<T>,
      ): Promise<T> => {
        if (!parentScope.accepting) {
          return Promise.reject(
            new DatabaseError('Nested transaction scope is ending', {}),
          );
        }
        const scope: NestedScope = {
          accepting: true,
          tail: Promise.resolve(),
          children: new Set(),
        };
        const child = {
          observed: false,
          handlers: new Set<Promise<void>>(),
          nativeTransfers: new Set<unknown>(),
          unhandledNativeTransfers: new Set<unknown>(),
          nativeCorrelationIds: new Set<number>(),
        } as PromiseObservation;
        parentScope.children.add(child);
        const current = enqueueInScope(parentScope, () =>
          scopeContext.run(scope, () => runScope(scope, callback)),
        );
        void current.catch((error) => {
          child.error = error;
        });
        // Preserve rejection observation through fulfillment-only `.then()`
        // and `.finally()` chains. Only a rejection handler (including the one
        // installed by `await`) makes a failed savepoint recoverable.
        return withRejectionObservation(current, child);
      };

      const nestedTransaction = (<T>(
        callback: (tx: DatabaseInterface) => Promise<T>,
      ): Promise<T> =>
        startNested(
          scopeContext.getStore() ?? rootScope,
          callback,
        )) as NestedTransaction;
      nestedTransaction.drain = () => {
        rootScope.accepting = false;
        return drainNestedScope(rootScope);
      };
      nestedTransaction.runOperation = <T>(
        operation: () => Promise<T>,
      ): Promise<T> => runBoundOperation(rootScope, operation);
      nestedTransaction.runNested = <T>(
        callback: (tx: DatabaseInterface) => Promise<T>,
      ): Promise<T> => {
        try {
          assertBoundScope(rootScope);
          return startNested(rootScope, callback);
        } catch (error) {
          return Promise.reject(error);
        }
      };
      return nestedTransaction;
    };

    /**
     * Executes a callback within a database transaction
     * Automatically commits on success or rolls back on error
     *
     * @param callback - Function to execute within transaction
     * @returns Promise resolving to callback result
     */
    const transaction = async <T>(
      callback: (tx: DatabaseInterface) => Promise<T>,
      preAcquiredLock?: Promise<() => void>,
    ): Promise<T> => {
      // Held across the whole BEGIN … COMMIT/ROLLBACK span. Without it two
      // overlapping calls raced on the one connection: the second BEGIN threw,
      // its catch ran ROLLBACK, and that rollback ended the *first*
      // transaction — half of its writes durable, half lost, and its promise
      // rejected, so the caller was told nothing had happened.
      const releaseConnection = await (preAcquiredLock ??
        connectionLock.acquire());
      try {
        if (!reservesTransaction) {
          let nestedTransaction: NestedTransaction | undefined;
          let transactionScope: TransactionScope | undefined;
          try {
            await client.execute({ sql: 'BEGIN TRANSACTION', args: [] });
            nestedTransaction = createNestedTransaction(client);
            transactionScope = createTransactionScope(
              client,
              nestedTransaction,
              'callback',
            );
            const activeScope = transactionScope;
            const result = await transactionCallbackContext.run(true, () =>
              callback(activeScope.database),
            );
            await transactionScope.sealAndDrain();
            await nestedTransaction.drain();
            await client.execute({ sql: 'COMMIT', args: [] });
            return result;
          } catch (error) {
            let failure = error;
            try {
              await transactionScope?.sealAndDrain();
            } catch (drainError) {
              if (drainError !== error) {
                failure = combineTransactionFailures(failure, drainError);
              }
            }
            try {
              await nestedTransaction?.drain();
            } catch (drainError) {
              if (drainError !== failure) {
                failure = combineTransactionFailures(failure, drainError);
              }
            }
            try {
              await client.execute({ sql: 'ROLLBACK', args: [] });
            } catch {
              // Nothing left to roll back.
            }
            throw failure;
          }
        }

        const transactionClient = await acquireTransaction();
        let nestedTransaction: NestedTransaction | undefined;
        let transactionScope: TransactionScope | undefined;
        try {
          nestedTransaction = createNestedTransaction(transactionClient);
          transactionScope = createTransactionScope(
            transactionClient,
            nestedTransaction,
            'callback',
          );
          const activeScope = transactionScope;
          const result = await transactionCallbackContext.run(true, () =>
            callback(activeScope.database),
          );
          await transactionScope.sealAndDrain();
          await nestedTransaction.drain();
          await transactionClient.commit();
          return result;
        } catch (error) {
          let failure = error;
          try {
            await transactionScope?.sealAndDrain();
          } catch (drainError) {
            if (drainError !== error) {
              failure = combineTransactionFailures(failure, drainError);
            }
          }
          try {
            await nestedTransaction?.drain();
          } catch (drainError) {
            if (drainError !== failure) {
              failure = combineTransactionFailures(failure, drainError);
            }
          }
          // A failing ROLLBACK must not replace the caller's error — SQLite
          // reports "cannot rollback - no transaction is active" whenever the
          // transaction is already gone, which says nothing about what failed.
          if (!transactionClient.closed) {
            try {
              await transactionClient.rollback();
            } catch (rollbackError) {
              if (!alreadyRolledBack(rollbackError)) {
                failure = combineTransactionFailures(failure, rollbackError);
              }
            }
          }
          throw failure;
        } finally {
          transactionClient.close();
        }
      } finally {
        releaseConnection();
      }
    };

    /**
     * Builds the transaction-scoped interface handed to a transaction callback.
     *
     * The only difference from the top-level interface is `transaction`: this
     * one re-enters the transaction already in progress under a savepoint
     * instead of issuing a second BEGIN. SQLite shares one connection, so the
     * old behaviour of re-exposing the top-level `transaction` sent a nested
     * call into `BEGIN` on a connection that was already in a transaction; that
     * throws, and the nested call's own ROLLBACK then discarded the *enclosing*
     * transaction's work while later writes silently committed in autocommit.
     */
    const createTransactionScope = (
      transactionClient: SqliteExecutor,
      nestedTransaction: NestedTransaction,
      kind: TransactionScopeKind,
      runOperation: TransactionOperationRunner = nestedTransaction.runOperation,
      runNested: NestedTransactionRunner = nestedTransaction.runNested,
    ): TransactionScope => {
      const scopedExecutor: SqliteExecutor = reservesTransaction
        ? {
            execute: (statement: any) => {
              const prepared = prepareStatement(statement);
              return transactionClient.executeScoped
                ? transactionClient.executeScoped(prepared)
                : transactionClient.execute(prepared);
            },
          }
        : transactionClient;
      let accepting = true;
      const pending = new Set<Promise<unknown>>();
      const operations = new Set<PromiseObservation & { error?: unknown }>();
      let drainPromise: Promise<void> | undefined;
      const bind = <T extends (...args: any[]) => Promise<any>>(
        fn: T,
        trackFailure = true,
      ): T =>
        ((...args: Parameters<T>) => {
          if (!accepting) {
            return Promise.reject(
              new DatabaseError('Transaction scope is ending or ended', {}),
            );
          }
          const run = () =>
            Promise.resolve(
              executorContext.run(scopedExecutor, () => fn(...args)),
            );
          const operation = reservesTransaction ? runOperation(run) : run();
          const tracked = {
            observed: false,
            handlers: new Set<Promise<void>>(),
            nativeTransfers: new Set<unknown>(),
            unhandledNativeTransfers: new Set<unknown>(),
            nativeCorrelationIds: new Set<number>(),
          } as PromiseObservation;
          operations.add(tracked);
          pending.add(operation);
          void operation.then(
            () => pending.delete(operation),
            (error) => {
              pending.delete(operation);
              if (trackFailure) tracked.error = error;
            },
          );
          return withRejectionObservation(operation, tracked);
        }) as T;
      const scopedInsert = bind(insert);
      const scopedGet = bind(get);
      const scopedList = bind(list);
      const scopedUpdate = bind(update);
      const scopedUpsert = bind(upsertInCurrentTransaction);
      const scopedGetOrInsert = bind(getOrInsert);
      const scopedDelete = bind(deleteRecords);
      const scopedCount = bind(count);
      const scopedMany = bind(many);
      const scopedSingle = bind(single);
      const scopedPluck = bind(pluck);
      const scopedExecute = bind(execute);
      const scopedQuery = bind(query);
      const scopedTableExists = bind(tableExists);
      const scopedGetTableSchema = bind(getTableSchema);
      const scopedSyncSchema = bind(syncSchema);
      const scopedTable = (tableName: string): TableInterface => {
        if (!accepting) {
          const reject = () =>
            Promise.reject(
              new DatabaseError('Transaction scope is ending or ended', {}),
            );
          return { insert: reject, get: reject, list: reject };
        }
        return {
          insert: (data) => scopedInsert(tableName, data),
          get: (where) => scopedGet(tableName, where),
          list: (where) => scopedList(tableName, where),
        };
      };

      // Do not assimilate the coordinator's observation-aware thenable here.
      // Awaited/caught savepoint rollback is recoverable; detached failure is
      // retained by the nested coordinator and propagated during root drain.
      const scopedTransaction = (<T>(
        callback: (tx: DatabaseInterface) => Promise<T>,
      ): Promise<T> => {
        if (!accepting) {
          return Promise.reject(
            new DatabaseError('Transaction scope is ending or ended', {}),
          );
        }
        return executorContext.run(scopedExecutor, () => runNested(callback));
      }) as typeof nestedTransaction;

      const scopedClient = {
        transactionReservation: 'exclusive' as const,
        execute: bind((statement: InStatement, args?: InArgs) =>
          scopedExecutor.execute(withExecuteArgs(statement, args)),
        ),
        transaction: () =>
          Promise.reject(
            new DatabaseError(
              'Use the transaction scope transaction() method instead of client.transaction()',
              {},
            ),
          ),
        close: () =>
          Promise.reject(
            new DatabaseError(
              'Transaction-scoped SQLite clients cannot be closed directly',
              {},
            ),
          ),
      };

      const txDb: DatabaseInterface = {
        url,
        engine,
        reopenOptions,
        client: reservesTransaction ? scopedClient : transactionClient,
        insert: scopedInsert,
        get: scopedGet,
        list: scopedList,
        update: scopedUpdate,
        upsert: scopedUpsert,
        getOrInsert: scopedGetOrInsert,
        delete: scopedDelete,
        count: scopedCount,
        table: scopedTable,
        many: scopedMany,
        single: scopedSingle,
        pluck: scopedPluck,
        execute: scopedExecute,
        query: scopedQuery,
        oo: scopedMany,
        oO: scopedSingle,
        ox: scopedPluck,
        xx: scopedExecute,
        tableExists: scopedTableExists,
        getTableSchema: scopedGetTableSchema,
        syncSchema: scopedSyncSchema,
        transaction: scopedTransaction,
      };
      provenance.transaction(txDb, kind);

      return {
        database: txDb,
        sealAndDrain: async () => {
          accepting = false;
          drainPromise ??= (async () => {
            while (pending.size > 0) {
              await Promise.allSettled([...pending]);
            }
            while (
              expandPromiseObservations(operations).some(
                (entry) => entry.handlers.size > 0,
              )
            ) {
              await Promise.all(
                expandPromiseObservations(operations).flatMap((entry) => [
                  ...entry.handlers,
                ]),
              );
            }
            await settleNativePromiseTransfers(operations);
            const failures = expandPromiseObservations(operations)
              .filter(
                (operation) => !operation.observed && 'error' in operation,
              )
              .map((operation) => operation.error);
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) {
              throw new AggregateError(
                failures,
                'Accepted transaction operations failed',
              );
            }
          })();
          return drainPromise;
        },
      };
    };

    /**
     * Begins a new transaction and returns a handle for manual control
     *
     * Unlike transaction(), this gives you explicit control over commit/rollback.
     * Ideal for test isolation where you want to rollback after each test.
     *
     * @returns Promise resolving to a TransactionHandle
     */
    const beginTransaction = async (
      preAcquiredLock?: Promise<() => void>,
    ): Promise<TransactionHandle> => {
      // The handle owns the connection until the caller ends it, so the lock
      // is held across the gap rather than around a single call. A handle that
      // is never committed or rolled back therefore blocks every later
      // transaction until the queue timeout reports it.
      const releaseConnection = await (preAcquiredLock ??
        connectionLock.acquire());
      let transactionClient: SqliteTransactionClientLike | undefined;
      try {
        if (reservesTransaction) {
          transactionClient = await acquireTransaction();
        } else {
          await client.execute({ sql: 'BEGIN TRANSACTION', args: [] });
        }
      } catch (error) {
        // No transaction was opened, so there is no handle to end it and
        // nothing left to release the connection.
        releaseConnection();
        throw error;
      }

      let active = true;
      let nestedTransaction: NestedTransaction | undefined;
      let transactionScope: TransactionScope | undefined;

      // COMMIT and ROLLBACK can both throw, and the transaction is over either
      // way, so the connection goes back before the error is rethrown.
      const end = async (command: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
        if (!active) {
          throw new DatabaseError('Transaction already ended', {});
        }
        active = false;
        try {
          let drainFailure: unknown;
          try {
            await transactionScope?.sealAndDrain();
          } catch (error) {
            drainFailure = error;
          }
          try {
            await nestedTransaction?.drain();
          } catch (error) {
            drainFailure = drainFailure
              ? combineTransactionFailures(drainFailure, error)
              : error;
          }
          if (drainFailure) throw drainFailure;
          if (transactionClient) {
            if (command === 'COMMIT') {
              await transactionClient.commit();
            } else {
              await transactionClient.rollback();
            }
          } else {
            await client.execute({ sql: command, args: [] });
          }
        } catch (error) {
          // COMMIT can fail and leave the transaction *open* — SQLite documents
          // exactly that for SQLITE_BUSY. Releasing the connection then would hand
          // the next queued caller a connection still inside a transaction: its
          // BEGIN would throw, and its catch would ROLLBACK, discarding this
          // transaction's work. So normalize before releasing, the way the pooled
          // adapter's discardTxClient does.
          let failure = error;
          if (transactionClient && !transactionClient.closed) {
            try {
              await transactionClient.rollback();
            } catch (rollbackError) {
              if (!alreadyRolledBack(rollbackError)) {
                failure = combineTransactionFailures(failure, rollbackError);
              }
            }
          } else if (!transactionClient) {
            try {
              await client.execute({ sql: 'ROLLBACK', args: [] });
            } catch (rollbackError) {
              failure = combineTransactionFailures(failure, rollbackError);
            }
          }
          throw failure;
        } finally {
          transactionClient?.close();
          releaseConnection();
        }
      };

      const commit = (): Promise<void> => end('COMMIT');

      const rollback = (): Promise<void> => end('ROLLBACK');

      const isActive = (): boolean => active;

      // Create a transaction-scoped database interface with commit/rollback.
      // The handle is inside a transaction for the same reason a callback scope
      // is, so it gets the same savepoint-based nesting rather than the
      // top-level `transaction`.
      const executor = transactionClient ?? client;
      nestedTransaction = createNestedTransaction(executor);
      transactionScope = createTransactionScope(
        executor,
        nestedTransaction,
        'manual',
      );
      const txHandle: TransactionHandle = {
        ...transactionScope.database,
        commit,
        rollback,
        isActive,
      };

      return provenance.transaction(txHandle, 'manual');
    };

    /**
     * Creates a table-specific interface for simplified table operations
     *
     * @param tableName - Table name
     * @returns TableInterface for the specified table
     */
    const table = (tableName: string): TableInterface => ({
      insert: (data) => insert(tableName, data),
      get: (where) => get(tableName, where),
      list: (where) => list(tableName, where),
    });

    /**
     * Parses a tagged template literal into a SQL query and values
     *
     * @param strings - Template strings
     * @param vars - Variables to interpolate into the query
     * @returns Object with SQL query and values array
     */
    const parseTemplate = (strings: TemplateStringsArray, ...vars: any[]) => {
      let sql = strings[0];
      const values = [];
      for (let i = 0; i < vars.length; i++) {
        values.push(vars[i]);
        sql += `?${strings[i + 1]}`;
      }
      return { sql, values };
    };

    /**
     * Executes a SQL query using template literals and returns a single value
     *
     * @param strings - Template strings
     * @param vars - Variables to interpolate into the query
     * @returns Promise resolving to a single value (first column of first row)
     * @throws Error if the query fails
     */
    const pluck = async (
      strings: TemplateStringsArray,
      ...vars: any[]
    ): Promise<any> => {
      const { sql, values } = parseTemplate(strings, ...vars);
      try {
        const result = await currentExecutor().execute({ sql, args: values });
        return result.rows[0]?.[Object.keys(result.rows[0])[0]] ?? null;
      } catch (e) {
        throw new DatabaseError('Failed to execute pluck query', {
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Executes a SQL query using template literals and returns a single row
     *
     * @param strings - Template strings
     * @param vars - Variables to interpolate into the query
     * @returns Promise resolving to a single result record or null
     * @throws Error if the query fails
     */
    const single = async (
      strings: TemplateStringsArray,
      ...vars: any[]
    ): Promise<Record<string, any> | null> => {
      const { sql, values } = parseTemplate(strings, ...vars);
      try {
        const result = await currentExecutor().execute({ sql, args: values });
        return result.rows[0] || null;
      } catch (e) {
        throw new DatabaseError('Failed to execute single query', {
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Executes a SQL query using template literals and returns multiple rows
     *
     * @param strings - Template strings
     * @param vars - Variables to interpolate into the query
     * @returns Promise resolving to array of result records
     * @throws Error if the query fails
     */
    const many = async (
      strings: TemplateStringsArray,
      ...vars: any[]
    ): Promise<Record<string, any>[]> => {
      const { sql, values } = parseTemplate(strings, ...vars);
      try {
        const result = await currentExecutor().execute({ sql, args: values });
        return result.rows;
      } catch (e) {
        throw new DatabaseError('Failed to execute many query', {
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Executes a SQL query using template literals without returning results
     *
     * @param strings - Template strings
     * @param vars - Variables to interpolate into the query
     * @returns Promise that resolves when the query completes
     * @throws Error if the query fails
     */
    const execute = async (
      strings: TemplateStringsArray,
      ...vars: any[]
    ): Promise<void> => {
      const { sql, values } = parseTemplate(strings, ...vars);
      try {
        await currentExecutor().execute({ sql, args: values });
      } catch (e) {
        throw new DatabaseError('Failed to execute query', {
          sql,
          values,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * Executes a raw SQL query with parameterized values
     *
     * @param str - SQL query string
     * @param values - Variables to use as parameters
     * @returns Promise resolving to query result with rows and metadata
     * @throws Error if the query fails
     */
    const query = async (str: string, ...values: any[]) => {
      const sql = str;
      const args = Array.isArray(values[0]) ? values[0] : values;
      try {
        const result = await currentExecutor().execute({ sql, args });
        return {
          command: sql.split(' ')[0].toUpperCase(),
          rowCount: result.rowsAffected ?? result.rows.length,
          oid: null,
          fields: Object.keys(result.rows[0] || {}).map((name) => ({
            name,
            tableID: 0,
            columnID: 0,
            dataTypeID: 0,
            dataTypeSize: -1,
            dataTypeModifier: -1,
            format: 'text',
          })),
          rows: result.rows,
        };
      } catch (e) {
        throw wrapDatabaseError('Failed to execute raw query', e, {
          sql,
          args,
        });
      }
    };

    // Shorthand aliases for query methods
    const oo = many; // (o)bjective-(o)bjects: returns multiple rows
    const oO = single; // (o)bjective-(O)bject: returns a single row
    const ox = pluck; // (o)bjective-(x): returns a single value
    const xx = execute; // (x)ecute-(x)ecute: executes without returning

    /**
     * Initialize database schemas from JSON manifest
     * Supports dependency resolution and schema overrides
     *
     * @param options - Schema initialization options
     * @returns Promise that resolves when schemas are initialized
     */
    const initializeSchemas = async (
      options: SchemaInitializationOptions,
    ): Promise<void> => {
      const schemaManager = new DatabaseSchemaManager();
      const currentDb: DatabaseInterface = {
        url,
        engine,
        reopenOptions,
        client,
        query,
        insert,
        update,
        upsert,
        get,
        list,
        getOrInsert,
        delete: deleteRecords,
        count,
        table,
        tableExists,
        many,
        single,
        pluck,
        execute,
        oo,
        oO,
        ox,
        xx,
        syncSchema,
        transaction,
      };

      await schemaManager.initializeSchemas(currentDb, options);
    };

    /**
     * Retrieves the schema information for a table
     *
     * @param table - Table name
     * @returns Promise resolving to table schema info or null if table doesn't exist
     * @throws Error if the query fails
     */
    const getTableSchema = async (
      table: string,
      schemaOptions?: GetTableSchemaOptions,
    ): Promise<TableSchemaInfo | null> => {
      // The name is only ever a bound parameter below, never interpolated.
      assertIntrospectionTableName(table);
      const optedIn =
        !!schemaOptions?.includeGenerated || !!schemaOptions?.includeHidden;

      try {
        // Check if table exists
        const exists = await tableExists(table);
        if (!exists) {
          return null;
        }

        // pragma_table_xinfo, unlike pragma_table_info, also lists generated
        // and hidden columns. Its `hidden` column is 0 for an ordinary
        // column, 1 for a hidden virtual-table column, 2 for a virtual
        // generated column and 3 for a stored generated column.
        const columnRows =
          await many`SELECT * FROM pragma_table_xinfo(${table})`;

        const columns: Record<string, TableColumnInfo> = {};
        for (const row of columnRows) {
          const kind = Number(row.hidden ?? 0);
          // Default: only ordinary columns, exactly what pragma_table_info
          // (0.115) listed. Generated / hidden columns are opt-in.
          if (kind === 0) {
            // always listed
          } else if (kind === 1) {
            if (!schemaOptions?.includeHidden) continue;
          } else if (!schemaOptions?.includeGenerated) {
            continue;
          }
          const colName = row.name as string;
          columns[colName] = {
            type: row.type as string,
            primaryKey: row.pk === 1,
            notNull: row.notnull === 1,
            defaultValue: row.dflt_value,
            ...(optedIn
              ? { generated: kind === 2 || kind === 3, hidden: kind === 1 }
              : {}),
          };
        }

        // Get index information from sqlite_master
        const indexRows = await many`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index'
          AND tbl_name = ${table}
          AND name NOT LIKE 'sqlite_%'
      `;

        const indexes: IndexDefinition[] = [];
        for (const row of indexRows) {
          const indexName = row.name as string;

          // Get index columns from pragma_index_info
          const indexInfoRows =
            await many`SELECT * FROM pragma_index_info(${indexName})`;

          const indexColumns: string[] = [];
          for (const infoRow of indexInfoRows) {
            indexColumns.push(infoRow.name as string);
          }

          // Check if index is unique from pragma_index_list
          const indexListRow =
            await single`SELECT * FROM pragma_index_list(${table}) WHERE name = ${indexName}`;

          indexes.push({
            name: indexName,
            columns: indexColumns,
            unique: indexListRow?.unique === 1,
          });
        }

        // Get foreign key information from pragma_foreign_key_list
        const fkRows =
          await many`SELECT * FROM pragma_foreign_key_list(${table})`;

        const foreignKeys: Array<{
          column: string;
          referencesTable: string;
          referencesColumn: string;
          onDelete?: string;
          onUpdate?: string;
        }> = [];

        for (const fkRow of fkRows) {
          foreignKeys.push({
            column: fkRow.from as string,
            referencesTable: fkRow.table as string,
            referencesColumn: fkRow.to as string,
            onDelete: fkRow.on_delete as string | undefined,
            onUpdate: fkRow.on_update as string | undefined,
          });
        }

        return {
          tableName: table,
          columns,
          indexes,
          foreignKeys,
        };
      } catch (e) {
        throw new DatabaseError('Failed to retrieve table schema', {
          table,
          originalError: formatDbError(e),
        });
      }
    };

    /**
     * ALTER TABLE operations for schema evolution
     */
    const alterTable = {
      /**
       * Adds a new column to an existing table
       *
       * @param table - Table name
       * @param column - Column definition with name
       * @returns Promise that resolves when column is added
       * @throws Error if the alter operation fails
       */
      addColumn: async (
        table: string,
        column: ColumnDefinitionWithName,
      ): Promise<void> => {
        validateTableName(table);
        validateColumnName(column.name);

        let sql: string | undefined;
        try {
          sql = generateAddColumnStatement(table, column, 'sqlite');
          await currentExecutor().execute({ sql, args: [] });
        } catch (e) {
          throw wrapDatabaseError('Failed to add column to table', e, {
            table,
            column: column.name,
            ...(sql ? { sql } : {}),
          });
        }
      },

      /**
       * Adds a new index to an existing table
       *
       * @param table - Table name
       * @param index - Index definition
       * @returns Promise that resolves when index is created
       * @throws Error if the create index operation fails
       */
      addIndex: async (
        table: string,
        index: IndexDefinition,
      ): Promise<void> => {
        validateTableName(table);
        validateIndexName(index.name);

        for (const col of index.columns) {
          validatePlainColumnName(col);
        }

        let sql: string | undefined;
        try {
          sql = generateCreateIndexStatement(table, index, 'sqlite');
          await currentExecutor().execute({ sql, args: [] });
        } catch (e) {
          throw wrapDatabaseError('Failed to create index on table', e, {
            table,
            index: index.name,
            ...(sql ? { sql } : {}),
          });
        }
      },
    };

    let closed = false;
    const rawClose = async () => {
      if (closed) return;
      await client.close();
      closed = true;
      releaseFile();
    };
    const db: DatabaseInterface = {
      url,
      engine,
      reopenOptions,
      client,
      query,
      insert,
      update,
      upsert,
      get,
      list,
      getOrInsert,
      delete: deleteRecords,
      count,
      table,
      tableExists,
      many,
      single,
      pluck,
      execute,
      oo,
      oO,
      ox,
      xx,
      syncSchema,
      initializeSchemas,
      transaction,
      beginTransaction,
      getTableSchema,
      alterTable,
      close: rawClose,
    };

    // The raw root is returned only when nothing reserves the connection;
    // otherwise the reserved spread below is the root and this object stays
    // internal.
    if (!reservesTransaction) return provenance.root(db);

    const barrier = createInvocationBarrier();
    const managedRootExecutor: SqliteExecutor = {
      execute: (statement: any) => {
        return client.execute(prepareStatement(statement));
      },
    };
    const rootCallbackError = (operation: 'close' | 'use'): DatabaseError =>
      operation === 'close'
        ? new DatabaseError(
            'Cannot close the SQLite database from inside its active transaction callback',
            {
              hint: 'Finish the transaction callback before closing the database.',
            },
          )
        : new DatabaseError(
            'Cannot use the root SQLite database from inside its active transaction callback',
            {
              hint: 'Use the transaction-scoped database passed to the callback.',
            },
          );
    const reservedClose = (): Promise<void> => {
      if (transactionCallbackContext.getStore() === true) {
        return Promise.reject(rootCallbackError('close'));
      }
      return barrier.close(async () => {
        if (connectionLock.held) {
          const releaseConnection = await connectionLock.acquire();
          releaseConnection();
        }
        await rawClose();
      });
    };
    const reserveManaged = <T extends (...args: any[]) => Promise<any>>(
      fn: T,
    ): T =>
      ((...args: Parameters<T>) => {
        if (transactionCallbackContext.getStore() === true) {
          return Promise.reject(rootCallbackError('use'));
        }
        const timeoutMs =
          options.transactionQueueTimeout ??
          DEFAULT_TRANSACTION_QUEUE_TIMEOUT_MS;
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(
              new DatabaseError(
                `Timed out after ${timeoutMs}ms waiting for the sqlite connection's current operation to finish`,
                { adapter: 'sqlite', timeoutMs },
              ),
            );
          }, timeoutMs);
        });
        const queued = barrier.run(async () => {
          if (expired) return deadline;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (connectionLock.held) {
            const releaseConnection = await connectionLock.acquire();
            releaseConnection();
          }
          return executorContext.run(managedRootExecutor, () => fn(...args));
        });
        return Promise.race([queued, deadline]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }) as T;
    const reservedTable = (tableName: string): TableInterface => {
      const scoped = table(tableName);
      return {
        insert: reserveManaged(scoped.insert),
        get: reserveManaged(scoped.get),
        list: reserveManaged(scoped.list),
      };
    };
    const reservedAlterTable = {
      addColumn: reserveManaged(alterTable.addColumn),
      addIndex: reserveManaged(alterTable.addIndex),
    };
    const reserveTransactionEntry = <T>(
      work: (preAcquiredLock: Promise<() => void>) => Promise<T>,
    ): Promise<T> => {
      if (transactionCallbackContext.getStore() === true) {
        return Promise.reject(rootCallbackError('use'));
      }
      // Start the deadline at invocation, but do not enqueue on connectionLock
      // until this call reaches its barrier turn. Speculatively taking the
      // connection while an earlier retrying upsert owns the barrier reverses
      // the normal connection -> nullable-key order and deadlocks both calls.
      const timeoutMs =
        options.transactionQueueTimeout ?? DEFAULT_TRANSACTION_QUEUE_TIMEOUT_MS;
      let expired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(
            new DatabaseError(
              `Timed out after ${timeoutMs}ms waiting for the sqlite connection's current transaction to finish`,
              { adapter: 'sqlite', timeoutMs },
            ),
          );
        }, timeoutMs);
      });
      const queued = barrier.run(async () => {
        if (expired) return deadline;
        const acquisition = connectionLock.acquire();
        try {
          const release = await Promise.race([acquisition, deadline]);
          if (expired) {
            release();
            return deadline;
          }
          // transactionQueueTimeout bounds only queue acquisition. Once this
          // invocation owns the connection, its callback/handle lifetime is
          // governed by the caller and must not be rejected by the old wait
          // deadline while it is actively doing work.
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          return work(Promise.resolve(release));
        } catch (error) {
          // A deadline can win while acquire() remains queued. Give that future
          // turn back immediately so a timed-out invocation never runs later or
          // strands callers behind it.
          if (expired)
            void acquisition.then(
              (release) => release(),
              () => {},
            );
          throw error;
        }
      });
      return Promise.race([queued, deadline]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };
    const reservedTransaction: typeof transaction = <T>(
      callback: (tx: DatabaseInterface) => Promise<T>,
    ) =>
      reserveTransactionEntry((preAcquiredLock) =>
        transaction(callback, preAcquiredLock),
      );
    const reservedBeginTransaction: typeof beginTransaction = () =>
      reserveTransactionEntry((preAcquiredLock) =>
        beginTransaction(preAcquiredLock),
      );
    const reservedClient = {
      transactionReservation: 'exclusive' as const,
      execute: reserveManaged((statement: InStatement, args?: InArgs) =>
        managedRootExecutor.execute(withExecuteArgs(statement, args)),
      ),
      transaction: () =>
        Promise.reject(
          new DatabaseError(
            'Use database.transaction() or database.beginTransaction() instead of client.transaction()',
            {},
          ),
        ),
      close: reservedClose,
    };

    // Preserve the remote root driver's additional operations. They open their
    // own streams and must not be used from a managed transaction callback.
    const publicClient = remote
      ? new Proxy(client, {
          get(target, property) {
            if (property === 'execute' || property === 'close') {
              return reservedClient[property];
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function'
              ? reserveManaged(value.bind(target))
              : value;
          },
        })
      : reservedClient;

    return provenance.root({
      ...db,
      client: publicClient,
      query: reserveManaged(query),
      insert: reserveManaged(insert),
      update: reserveManaged(update),
      upsert: reserveManaged(upsert),
      get: reserveManaged(get),
      list: reserveManaged(list),
      getOrInsert: reserveManaged(getOrInsert),
      delete: reserveManaged(deleteRecords),
      count: reserveManaged(count),
      table: reservedTable,
      tableExists: reserveManaged(tableExists),
      many: reserveManaged(many),
      single: reserveManaged(single),
      pluck: reserveManaged(pluck),
      execute: reserveManaged(execute),
      oo: reserveManaged(oo),
      oO: reserveManaged(oO),
      ox: reserveManaged(ox),
      xx: reserveManaged(xx),
      syncSchema: reserveManaged(syncSchema),
      initializeSchemas: reserveManaged(initializeSchemas),
      transaction: reservedTransaction,
      beginTransaction: reservedBeginTransaction,
      getTableSchema: reserveManaged(getTableSchema),
      alterTable: reservedAlterTable,
      close: reservedClose,
    });
  })();
}
