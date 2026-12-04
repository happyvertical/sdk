/**
 * Process-local coordinator for lazy, coalesced, fenced pull-request readiness
 * reads.
 *
 * Deliveries are invalidation hints only: the coordinator never applies
 * payload state and never orders deliveries by receipt, occurrence, or commit
 * time. Every answer comes from an authoritative provider read that began
 * after every hint relevant to it. Durable delivery storage and fan-out belong
 * to SMRT; tenant authorization and evidence epochs belong to the consumer.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  correlateForgeEvent,
  type ForgeEventCorrelation,
} from './correlation.js';
import { ForgeError } from './errors.js';
import {
  evaluatePullRequestReadiness,
  type ForgeReadinessBlocker,
  type ForgeResolvedRequiredCheck,
  sameSha,
} from './readiness.js';
import type {
  ForgePullRequestFacts,
  ForgePullRequestStatus,
  ForgePullRequestStatusInput,
  ForgeReadinessSource,
} from './readiness-types.js';
import type { ForgeEventEnvelope, ForgeProvider } from './types.js';

/**
 * Structural subset of a `@happyvertical/cache` adapter. Errors are treated as
 * misses; the coordinator never trusts an entry it did not just write.
 */
export interface ForgeReadinessCache {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<unknown>;
}

/** Options for {@link ForgeReadinessCoordinator}. */
export interface ForgeReadinessCoordinatorOptions {
  /** Defaults to a bounded in-memory cache. */
  cache?: ForgeReadinessCache;
  /** Freshness of settled snapshots. Default 30 000. */
  ttlMs?: number;
  /** Freshness while mergeability is unknown or checks are pending. Default 5 000. */
  unsettledTtlMs?: number;
  /** Tracked pull requests and default-cache entries. Default 1 000. */
  maxEntries?: number;
  /** Hint identities remembered per level before widening. Default 10 000. */
  maxHints?: number;
  /** Delivery ids remembered for deduplication. Default 10 000. */
  maxDeliveries?: number;
  /** Provider read timeout. Default 30 000. */
  refreshTimeoutMs?: number;
  /** Refreshes a read may discard as superseded before failing closed. Default 3. */
  maxAttempts?: number;
  /** Backoff when a rate limit carries no reset. Default 60 000. */
  defaultRateLimitBackoffMs?: number;
  /** Upper bound on any rate-limit backoff. Default 3 600 000. */
  maxRateLimitBackoffMs?: number;
  /** Clock. Default `Date.now`. */
  now?: () => number;
}

/** One status read. */
export interface ForgePullRequestStatusRequest {
  /**
   * Opaque identity of the authority the caller holds (tenant, installation,
   * token). Results, in-flight reads, and backoff are never shared across
   * scopes.
   */
  authorizationScope: string;
  /** Authorized reader bound to `input.repository`. */
  source: ForgeReadinessSource;
  input: ForgePullRequestStatusInput;
  /** Authoritative reconciliation: only accept a read that begins after this call. */
  refresh?: boolean;
}

/** Why a snapshot carries no provider facts. */
export type ForgeUpstreamBlockerCode =
  | 'authorization_revoked'
  | 'refresh_timeout'
  | 'superseded'
  | 'upstream_authentication_failed'
  | 'upstream_failure'
  | 'upstream_invalid_response'
  | 'upstream_not_found'
  | 'upstream_rate_limited';

/** Upstream condition that prevented an authoritative read. */
export interface ForgeUpstreamBlocker {
  code: ForgeUpstreamBlockerCode;
  retryable: boolean;
  /** Earliest time a retry can succeed, when known. */
  retryAt?: Date;
  requestId?: string;
  status?: number;
}

/**
 * Relation of this read's head to the previous read of the same key. Derived
 * from deliveries, which can be lost: `no_change_observed` is not proof that
 * the head never moved in between (A->B->A).
 */
export type ForgeHeadContinuity =
  | 'head_changed'
  | 'initial'
  | 'no_change_observed'
  | 'possibly_changed';

/** Provenance of the provider read behind a snapshot. */
export interface ForgeSnapshotRevision {
  coordinatorId: string;
  /** Coordinator sequence at which the provider read began. Never reused. */
  sequence: number;
  fetchStartedAt: Date;
  fetchedAt: Date;
  headContinuity: ForgeHeadContinuity;
  previousHeadSha?: string;
}

/** Readiness answer plus the evidence behind it. */
export interface ForgePullRequestSnapshot extends ForgePullRequestStatus {
  forgeProvider: ForgeProvider;
  repository: string;
  prNumber: number;
  /** Head the caller asked about, when it asked about one. */
  requestedHeadSha?: string;
  /** Head the provider reported. Absent when no read succeeded. */
  headSha?: string;
  blockers: ForgeReadinessBlocker[];
  requiredChecks: ForgeResolvedRequiredCheck[];
  /** Facts behind the answer. Absent on failure and on head mismatch. */
  facts?: ForgePullRequestFacts;
  /** Present when no authoritative read backs this snapshot. */
  upstream?: ForgeUpstreamBlocker;
  /** Present when an authoritative read backs this snapshot. */
  revision?: ForgeSnapshotRevision;
}

/** Explicit invalidation target. Omitted fields widen the target. */
export interface ForgeInvalidationSelector {
  forgeProvider?: ForgeProvider;
  repository?: string;
  prNumber?: number;
  headSha?: string;
  /** Branch name or `refs/heads/` ref. */
  ref?: string;
}

/** Result of {@link ForgeReadinessCoordinator.observe}. */
export interface ForgeObserveResult {
  /** The delivery id was already observed; nothing was invalidated. */
  duplicate: boolean;
  correlation: ForgeEventCorrelation;
  /** Tracked pull requests the delivery invalidated. */
  affected: ForgePullRequestStatusInput[];
}

interface Context {
  scope: string;
  provider: ForgeProvider;
  repository: string;
  repoKey: string;
  prNumber: number;
  headSha?: string;
  key: string;
  source: ForgeReadinessSource;
}

interface Revision {
  sequence: number;
  fetchStartedAt: number;
  fetchedAt: number;
  headContinuity: ForgeHeadContinuity;
  previousHeadSha?: string;
}

interface CacheEntry {
  coordinatorId: string;
  key: string;
  facts: ForgePullRequestFacts;
  revision: Revision;
  registeredHeads: string[];
  expiresAt: number;
}

type Outcome =
  | {
      kind: 'ok';
      facts: ForgePullRequestFacts;
      revision: Revision;
      registeredHeads: ReadonlySet<string>;
    }
  | { kind: 'stale' }
  | { kind: 'failed'; upstream: ForgeUpstreamBlocker; detail: string };

interface Refresh {
  state: KeyState;
  ctx: Context;
  begun: boolean;
  settled: boolean;
  startSeq?: number;
  pendingHeads: Set<string>;
  registeredHeads: ReadonlySet<string>;
  controller: AbortController;
  promise: Promise<Outcome>;
}

interface KeyState {
  ctx: Pick<
    Context,
    'scope' | 'provider' | 'repository' | 'repoKey' | 'prNumber' | 'key'
  >;
  cacheKey: string;
  latest?: Refresh;
  inflight: Set<Refresh>;
  /** Sequence of the newest committed read; cache entries must match it. */
  committedSeq?: number;
  /**
   * Start sequence of the newest read that finished, successfully or not.
   * Monotonic and never cleared: a read that began earlier can never commit or
   * be served, so a newer failure fences older in-flight reads.
   */
  fenceSeq: number;
  /** The failure that set `fenceSeq`, if the newest finished read failed. */
  lastFailure?: { seq: number; upstream: ForgeUpstreamBlocker; detail: string };
  previous?: {
    headSha: string;
    startSeq: number;
    headRef?: string;
    baseRef?: string;
  };
  revoked: boolean;
}

const MAX_REGISTERED_HEADS = 32;

function sep(...parts: (string | number)[]): string {
  return JSON.stringify(parts);
}

/**
 * Bounded identity -> sequence map. Evicting an identity raises its parent
 * floor, so eviction can only over-invalidate.
 */
class HintLevel {
  readonly #map = new Map<string, number>();
  constructor(
    readonly max: number,
    readonly onEvict: (key: string, seq: number) => void,
  ) {}

  record(key: string, seq: number): void {
    const current = this.#map.get(key) ?? 0;
    this.#map.delete(key);
    this.#map.set(key, Math.max(current, seq));
    while (this.#map.size > this.max) {
      const oldest = this.#map.entries().next().value;
      if (oldest === undefined) break;
      this.#map.delete(oldest[0]);
      this.onEvict(oldest[0], oldest[1]);
    }
  }

  get(key: string): number {
    return this.#map.get(key) ?? 0;
  }
}

/** Three-level hint store: identity -> repository -> provider -> global. */
class HintStore {
  global = 0;
  readonly providers: HintLevel;
  readonly repos: HintLevel;
  readonly ids: HintLevel;

  constructor(max: number) {
    this.providers = new HintLevel(max, (_k, seq) => {
      this.global = Math.max(this.global, seq);
    });
    this.repos = new HintLevel(max, (key, seq) => {
      const [provider] = JSON.parse(key) as [string];
      this.providers.record(provider, seq);
    });
    this.ids = new HintLevel(max, (key, seq) => {
      const [provider, repo] = JSON.parse(key) as [string, string];
      this.repos.record(sep(provider, repo), seq);
    });
  }

  recordGlobal(seq: number): void {
    this.global = Math.max(this.global, seq);
  }

  recordProvider(provider: string, seq: number): void {
    this.providers.record(provider, seq);
  }

  recordRepo(provider: string, repo: string, seq: number): void {
    this.repos.record(sep(provider, repo), seq);
  }

  recordId(provider: string, repo: string, id: string, seq: number): void {
    this.ids.record(sep(provider, repo, id), seq);
  }

  /** Highest hint sequence relevant to the given identities. */
  max(provider: string, repo: string, ids: readonly string[]): number {
    let result = Math.max(
      this.global,
      this.providers.get(provider),
      this.repos.get(sep(provider, repo)),
    );
    for (const id of ids) {
      result = Math.max(result, this.ids.get(sep(provider, repo, id)));
    }
    return result;
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function prId(n: number): string {
  return `pr:${n}`;
}
function shaId(sha: string): string {
  return `sha:${sha.toLowerCase()}`;
}
function refId(ref: string): string {
  return `ref:${ref.startsWith('refs/heads/') ? ref.slice(11) : ref}`;
}

/** Hint identities a successful read depends on. */
function factIds(prNumber: number, facts: ForgePullRequestFacts): string[] {
  const pr = facts.pullRequest;
  const ids = [prId(prNumber)];
  if (isText(pr.headSha)) ids.push(shaId(pr.headSha));
  if (isText(pr.baseSha)) ids.push(shaId(pr.baseSha));
  if (isText(pr.headRef)) ids.push(refId(pr.headRef));
  if (isText(pr.baseRef)) ids.push(refId(pr.baseRef));
  return ids;
}

/** Default bounded in-memory cache. Values are cloned on the way in and out. */
class MemoryReadinessCache implements ForgeReadinessCache {
  readonly #map = new Map<string, { value: unknown; expiresAt: number }>();
  constructor(
    readonly max: number,
    readonly now: () => number,
  ) {}

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.#map.get(key);
    if (entry === undefined) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.#map.delete(key);
      return undefined;
    }
    return structuredClone(entry.value) as T;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.#map.delete(key);
    this.#map.set(key, {
      value: structuredClone(value),
      expiresAt:
        ttlSeconds === undefined
          ? Number.POSITIVE_INFINITY
          : this.now() + ttlSeconds * 1000,
    });
    while (this.#map.size > this.max) {
      const oldest = this.#map.keys().next().value;
      if (oldest === undefined) break;
      this.#map.delete(oldest);
    }
  }

  async delete(key: string): Promise<boolean> {
    return this.#map.delete(key);
  }
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function reviveDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return undefined;
}

/** Restores dates lost by JSON-serializing cache adapters. */
function reviveFacts(facts: ForgePullRequestFacts): ForgePullRequestFacts {
  const checks = facts.requiredChecks;
  if (checks?.status !== 'known' || !Array.isArray(checks.value?.headChecks)) {
    return facts;
  }
  return {
    ...facts,
    requiredChecks: {
      status: 'known',
      value: {
        ...checks.value,
        headChecks: checks.value.headChecks.map((check) => {
          const startedAt = reviveDate(check.startedAt);
          const completedAt = reviveDate(check.completedAt);
          const { startedAt: _s, completedAt: _c, ...rest } = check;
          return {
            ...rest,
            ...(startedAt ? { startedAt } : {}),
            ...(completedAt ? { completedAt } : {}),
          };
        }),
      },
    },
  };
}

function isCacheEntry(value: unknown): value is CacheEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<CacheEntry>;
  return (
    typeof entry.coordinatorId === 'string' &&
    typeof entry.key === 'string' &&
    typeof entry.expiresAt === 'number' &&
    Array.isArray(entry.registeredHeads) &&
    typeof entry.revision?.sequence === 'number' &&
    typeof entry.facts?.pullRequest === 'object' &&
    entry.facts.pullRequest !== null
  );
}

function upstreamFromError(
  error: unknown,
  now: number,
  defaultBackoffMs: number,
  maxBackoffMs: number,
): { upstream: ForgeUpstreamBlocker; detail: string } {
  if (!(error instanceof ForgeError)) {
    return {
      upstream: { code: 'upstream_failure', retryable: true },
      detail: 'provider read failed',
    };
  }
  const base = {
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...(error.status === undefined ? {} : { status: error.status }),
  };
  const statusText = error.status === undefined ? '' : ` (${error.status})`;
  switch (error.code) {
    case 'RATE_LIMITED': {
      let until = now + defaultBackoffMs;
      const after = error.rateLimit?.retryAfterMs;
      const reset = error.rateLimit?.resetAt?.getTime();
      if (typeof after === 'number' && Number.isFinite(after) && after > 0) {
        until = now + after;
      } else if (typeof reset === 'number' && reset > now) {
        until = reset;
      }
      until = Math.min(until, now + maxBackoffMs);
      return {
        upstream: {
          code: 'upstream_rate_limited',
          retryable: true,
          retryAt: new Date(until),
          ...base,
        },
        detail: `provider rate limit until ${new Date(until).toISOString()}`,
      };
    }
    case 'AUTHENTICATION_FAILED':
      return {
        upstream: {
          code: 'upstream_authentication_failed',
          retryable: false,
          ...base,
        },
        detail: `provider rejected credentials${statusText}`,
      };
    case 'NOT_FOUND':
      return {
        upstream: { code: 'upstream_not_found', retryable: false, ...base },
        detail: `pull request not found or not visible${statusText}`,
      };
    default:
      return {
        upstream: {
          code: 'upstream_failure',
          retryable: error.retryable,
          ...base,
        },
        detail: `${error.code}${statusText}`,
      };
  }
}

/**
 * Coalesces, caches, and fences pull-request readiness reads within one
 * process.
 *
 * - One provider read per key at a time; concurrent callers share it and each
 *   is evaluated against its own requested head.
 * - Every result is checked against invalidation hints recorded after its read
 *   began; stale results are never cached or served, and never replace a newer
 *   committed read.
 * - Provider failures never throw and never fall back to an earlier snapshot.
 */
export class ForgeReadinessCoordinator {
  /** Distinguishes this instance's cache entries from any other writer's. */
  readonly coordinatorId: string = randomUUID();
  readonly #cache: ForgeReadinessCache;
  readonly #ttlMs: number;
  readonly #unsettledTtlMs: number;
  readonly #maxEntries: number;
  readonly #maxDeliveries: number;
  readonly #timeoutMs: number;
  readonly #maxAttempts: number;
  readonly #defaultBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #now: () => number;
  #seq = 0;
  readonly #hints: HintStore;
  readonly #headHints: HintStore;
  readonly #keys = new Map<string, KeyState>();
  readonly #deliveries = new Set<string>();
  readonly #backoff = new Map<string, number>();
  /** Sequence of the latest `forget` per scope, kept while requests are active. */
  readonly #revokedAt = new Map<string, number>();
  #active = 0;

  constructor(options: ForgeReadinessCoordinatorOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = positive(options.ttlMs, 30_000);
    this.#unsettledTtlMs = Math.min(
      positive(options.unsettledTtlMs, 5_000),
      this.#ttlMs,
    );
    this.#maxEntries = Math.floor(positive(options.maxEntries, 1_000));
    const maxHints = Math.floor(positive(options.maxHints, 10_000));
    this.#maxDeliveries = Math.floor(positive(options.maxDeliveries, 10_000));
    this.#timeoutMs = positive(options.refreshTimeoutMs, 30_000);
    this.#maxAttempts = Math.floor(positive(options.maxAttempts, 3));
    this.#defaultBackoffMs = positive(
      options.defaultRateLimitBackoffMs,
      60_000,
    );
    this.#maxBackoffMs = positive(options.maxRateLimitBackoffMs, 3_600_000);
    this.#cache =
      options.cache ?? new MemoryReadinessCache(this.#maxEntries, this.#now);
    this.#hints = new HintStore(maxHints);
    this.#headHints = new HintStore(maxHints);
  }

  /**
   * Returns the readiness of one pull request, reading the provider only when
   * no valid cached read exists.
   * @throws {ForgeError} `INVALID_INPUT` or `AUTHORITY_MISMATCH` for caller
   * errors. Provider failures resolve to fail-closed snapshots instead.
   */
  async getPullRequestStatus(
    request: ForgePullRequestStatusRequest,
  ): Promise<ForgePullRequestSnapshot> {
    const ctx = this.#validate(request);
    this.#active++;
    try {
      return await this.#getStatus(ctx, request.refresh === true);
    } finally {
      this.#active--;
      if (this.#active === 0) this.#revokedAt.clear();
    }
  }

  async #getStatus(
    ctx: Context,
    forced: boolean,
  ): Promise<ForgePullRequestSnapshot> {
    const requestSeq = this.#next();
    const revoked = () =>
      (this.#revokedAt.get(ctx.scope) ?? 0) > requestSeq
        ? this.#failure(ctx, ...this.#revokedParts())
        : undefined;
    const freshAfter = forced ? requestSeq : undefined;
    let mustRegister = false;
    let headRetried = false;
    let attempts = 0;

    for (;;) {
      const backoff = this.#backoffUntil(ctx);
      if (backoff !== undefined) {
        return this.#failure(
          ctx,
          { code: 'upstream_rate_limited', retryable: true, retryAt: backoff },
          `provider rate limit until ${backoff.toISOString()}`,
        );
      }

      if (!mustRegister) {
        const read = await this.#readCache(ctx);
        const revokedDuringRead = revoked();
        if (revokedDuringRead) return revokedDuringRead;
        // A forced read only accepts a provider read that began after the call.
        const cached =
          read !== undefined &&
          (freshAfter === undefined || read.revision.sequence > freshAfter)
            ? read
            : undefined;
        if (cached !== undefined) {
          const mismatch =
            ctx.headSha !== undefined &&
            !sameSha(cached.facts.pullRequest.headSha, ctx.headSha);
          if (
            !mismatch ||
            headRetried ||
            cached.registeredHeads.includes(ctx.headSha?.toLowerCase() ?? '')
          ) {
            return this.#snapshot(ctx, cached.facts, cached.revision);
          }
          headRetried = true;
          mustRegister = true;
          continue;
        }
      }

      const refresh = this.#joinOrStart(ctx, freshAfter, mustRegister);
      const outcome = await refresh.promise;
      const revokedDuringRefresh = revoked();
      if (revokedDuringRefresh) return revokedDuringRefresh;
      if (outcome.kind === 'failed') {
        return this.#failure(ctx, outcome.upstream, outcome.detail);
      }
      if (outcome.kind === 'ok' && !this.#stillValid(ctx, outcome)) {
        // A newer read failed after this one began: report that failure
        // instead of serving older facts or hammering a failing provider.
        const failure = this.#fenceFailure(ctx, outcome.revision.sequence);
        if (failure) return failure;
      }
      if (outcome.kind === 'stale' || !this.#stillValid(ctx, outcome)) {
        attempts++;
        if (attempts >= this.#maxAttempts) {
          return this.#failure(
            ctx,
            { code: 'superseded', retryable: true },
            `provider state changed during ${attempts} consecutive reads`,
          );
        }
        continue;
      }
      const mismatch =
        ctx.headSha !== undefined &&
        !sameSha(outcome.facts.pullRequest.headSha, ctx.headSha);
      if (
        mismatch &&
        !headRetried &&
        !outcome.registeredHeads.has(ctx.headSha?.toLowerCase() ?? '')
      ) {
        // The read may have begun before this caller learned of its head.
        headRetried = true;
        mustRegister = true;
        continue;
      }
      return this.#snapshot(ctx, outcome.facts, outcome.revision);
    }
  }

  /** Authoritative reconciliation: `getPullRequestStatus` with `refresh: true`. */
  reconcile(
    request: Omit<ForgePullRequestStatusRequest, 'refresh'>,
  ): Promise<ForgePullRequestSnapshot> {
    return this.getPullRequestStatus({ ...request, refresh: true });
  }

  /**
   * Records a verified delivery as an invalidation hint. Payload state is never
   * applied. Without `authorizationScope` the hint applies to every scope;
   * hints are always recorded across scopes because invalidating is safe.
   */
  observe(
    envelope: ForgeEventEnvelope,
    options: { authorizationScope?: string } = {},
  ): ForgeObserveResult {
    const correlation = correlateForgeEvent(envelope);
    if (
      typeof envelope.deliveryId === 'string' &&
      envelope.deliveryId.length > 0
    ) {
      const id = sep(
        options.authorizationScope ?? '',
        envelope.provider,
        envelope.deliveryId,
      );
      if (this.#deliveries.has(id)) {
        return { duplicate: true, correlation, affected: [] };
      }
      this.#deliveries.add(id);
      while (this.#deliveries.size > this.#maxDeliveries) {
        const oldest = this.#deliveries.values().next().value;
        if (oldest === undefined) break;
        this.#deliveries.delete(oldest);
      }
    }
    const seq = this.#next();
    this.#recordCorrelation(
      correlation,
      seq,
      envelope.observation?.kind === 'push',
    );
    return {
      duplicate: false,
      correlation,
      affected: this.#affected(seq, options.authorizationScope),
    };
  }

  /**
   * Invalidates matching reads across all scopes. An empty selector
   * invalidates everything. Returns the tracked pull requests invalidated.
   */
  invalidate(
    selector: ForgeInvalidationSelector = {},
  ): ForgePullRequestStatusInput[] {
    const seq = this.#next();
    const { forgeProvider: provider, repository } = selector;
    if (provider === undefined) {
      this.#hints.recordGlobal(seq);
      this.#headHints.recordGlobal(seq);
    } else if (repository === undefined) {
      this.#hints.recordProvider(provider, seq);
      this.#headHints.recordProvider(provider, seq);
    } else {
      const repo = repository.toLowerCase();
      const ids: string[] = [];
      if (selector.prNumber !== undefined) ids.push(prId(selector.prNumber));
      if (selector.headSha) ids.push(shaId(selector.headSha));
      if (selector.ref) ids.push(refId(selector.ref));
      if (ids.length === 0) this.#hints.recordRepo(provider, repo, seq);
      for (const id of ids) this.#hints.recordId(provider, repo, id, seq);
    }
    return this.#affected(seq);
  }

  /**
   * Drops all state for an authorization scope (for example after revocation)
   * and fences its in-flight reads: their waiters receive a fail-closed
   * `authorization_revoked` snapshot and nothing they read is cached.
   */
  async forget(authorizationScope: string): Promise<void> {
    const deletes: Promise<unknown>[] = [];
    if (this.#active > 0) {
      this.#revokedAt.set(authorizationScope, this.#next());
    }
    for (const [key, state] of this.#keys) {
      if (state.ctx.scope !== authorizationScope) continue;
      state.revoked = true;
      state.committedSeq = undefined;
      for (const refresh of state.inflight) refresh.controller.abort();
      this.#keys.delete(key);
      deletes.push(this.#safeDelete(state.cacheKey));
    }
    for (const key of [...this.#backoff.keys()]) {
      if ((JSON.parse(key) as [string])[0] === authorizationScope) {
        this.#backoff.delete(key);
      }
    }
    await Promise.all(deletes);
  }

  #next(): number {
    this.#seq += 1;
    return this.#seq;
  }

  #validate(request: ForgePullRequestStatusRequest): Context {
    const invalid = (message: string) =>
      new ForgeError(message, 'INVALID_INPUT');
    if (typeof request !== 'object' || request === null) {
      throw invalid('Status request is required');
    }
    const { authorizationScope: scope, source, input } = request;
    if (typeof scope !== 'string' || scope.length === 0) {
      throw invalid('authorizationScope must be a non-empty string');
    }
    if (typeof input !== 'object' || input === null) {
      throw invalid('input is required');
    }
    const { forgeProvider: provider, repository, prNumber, headSha } = input;
    if (typeof provider !== 'string' || provider.length === 0) {
      throw invalid('forgeProvider must be a non-empty string');
    }
    if (
      typeof repository !== 'string' ||
      !/^[^/\s]+\/[^/\s]+$/.test(repository)
    ) {
      throw invalid('repository must be owner/name');
    }
    if (
      typeof prNumber !== 'number' ||
      !Number.isSafeInteger(prNumber) ||
      prNumber <= 0
    ) {
      throw invalid('prNumber must be a positive integer');
    }
    if (
      headSha !== undefined &&
      (typeof headSha !== 'string' || !/^[0-9a-f]{4,64}$/i.test(headSha))
    ) {
      throw invalid('headSha must be a hexadecimal commit SHA');
    }
    if (
      typeof source !== 'object' ||
      source === null ||
      typeof source.getPullRequestFacts !== 'function'
    ) {
      throw invalid('source must be a readiness source');
    }
    if (
      source.provider !== provider ||
      typeof source.repository !== 'string' ||
      source.repository.toLowerCase() !== repository.toLowerCase()
    ) {
      throw new ForgeError(
        'Readiness source is not bound to the requested repository',
        'AUTHORITY_MISMATCH',
        { provider },
      );
    }
    const repoKey = repository.toLowerCase();
    return {
      scope,
      provider,
      repository,
      repoKey,
      prNumber,
      ...(headSha === undefined ? {} : { headSha }),
      key: sep(scope, provider, repoKey, prNumber),
      source,
    };
  }

  #state(ctx: Context): KeyState {
    let state = this.#keys.get(ctx.key);
    if (state !== undefined) {
      this.#keys.delete(ctx.key);
      this.#keys.set(ctx.key, state);
      return state;
    }
    const cacheKey = `forge-readiness-${createHash('sha256')
      .update(sep(this.coordinatorId, ctx.key))
      .digest('hex')}`;
    state = {
      ctx: {
        scope: ctx.scope,
        provider: ctx.provider,
        repository: ctx.repository,
        repoKey: ctx.repoKey,
        prNumber: ctx.prNumber,
        key: ctx.key,
      },
      cacheKey,
      inflight: new Set(),
      revoked: false,
      fenceSeq: 0,
    };
    this.#keys.set(ctx.key, state);
    if (this.#keys.size > this.#maxEntries) {
      for (const [key, candidate] of this.#keys) {
        if (this.#keys.size <= this.#maxEntries) break;
        if (candidate.inflight.size > 0 || candidate === state) continue;
        // Forgetting committedSeq makes any surviving cache entry a miss.
        this.#keys.delete(key);
        void this.#safeDelete(candidate.cacheKey);
      }
    }
    return state;
  }

  #backoffUntil(ctx: Context): Date | undefined {
    const key = sep(ctx.scope, ctx.provider);
    const until = this.#backoff.get(key);
    if (until === undefined) return undefined;
    if (this.#now() >= until) {
      this.#backoff.delete(key);
      return undefined;
    }
    return new Date(until);
  }

  async #safeDelete(key: string): Promise<void> {
    try {
      await this.#cache.delete(key);
    } catch {
      // A surviving entry no longer matches committedSeq, so it is a miss.
    }
  }

  async #readCache(ctx: Context): Promise<CacheEntry | undefined> {
    const state = this.#state(ctx);
    const committed = state.committedSeq;
    if (committed === undefined) return undefined;
    let raw: unknown;
    try {
      raw = await this.#cache.get<CacheEntry>(state.cacheKey);
    } catch {
      return undefined;
    }
    // Re-check after the await: anything may have changed meanwhile.
    if (
      !isCacheEntry(raw) ||
      raw.coordinatorId !== this.coordinatorId ||
      raw.key !== ctx.key ||
      this.#keys.get(ctx.key) !== state ||
      state.revoked ||
      state.committedSeq !== committed ||
      raw.revision.sequence !== committed ||
      this.#now() >= raw.expiresAt
    ) {
      return undefined;
    }
    const facts = reviveFacts(raw.facts);
    const revision = raw.revision;
    if (
      this.#hints.max(ctx.provider, ctx.repoKey, factIds(ctx.prNumber, facts)) >
      revision.sequence
    ) {
      return undefined;
    }
    return { ...raw, facts };
  }

  /** Validity check that can run before the head is known. */
  #partialHint(state: KeyState): number {
    const ids = [prId(state.ctx.prNumber)];
    const prev = state.previous;
    if (prev !== undefined) {
      ids.push(shaId(prev.headSha));
      if (prev.headRef) ids.push(refId(prev.headRef));
      if (prev.baseRef) ids.push(refId(prev.baseRef));
    }
    return this.#hints.max(state.ctx.provider, state.ctx.repoKey, ids);
  }

  #stillValid(
    ctx: Context,
    outcome: Extract<Outcome, { kind: 'ok' }>,
  ): boolean {
    const state = this.#keys.get(ctx.key);
    if (state === undefined || state.revoked) return false;
    if (outcome.revision.sequence < state.fenceSeq) return false;
    if (
      state.committedSeq !== undefined &&
      state.committedSeq > outcome.revision.sequence
    ) {
      return false;
    }
    return (
      this.#hints.max(
        ctx.provider,
        ctx.repoKey,
        factIds(ctx.prNumber, outcome.facts),
      ) <= outcome.revision.sequence
    );
  }

  #joinOrStart(
    ctx: Context,
    freshAfter: number | undefined,
    mustRegister: boolean,
  ): Refresh {
    const state = this.#state(ctx);
    const latest = state.latest;
    const head = ctx.headSha?.toLowerCase();
    if (latest !== undefined && !latest.settled) {
      let joinable: boolean;
      if (!latest.begun) joinable = true;
      else if (mustRegister) joinable = false;
      else if (freshAfter !== undefined) {
        joinable = (latest.startSeq ?? 0) > freshAfter;
      } else {
        joinable = this.#partialHint(state) <= (latest.startSeq ?? 0);
      }
      if (joinable) {
        if (
          !latest.begun &&
          head &&
          latest.pendingHeads.size < MAX_REGISTERED_HEADS
        ) {
          latest.pendingHeads.add(head);
        }
        return latest;
      }
    }
    const refresh: Refresh = {
      state,
      ctx,
      begun: false,
      settled: false,
      pendingHeads: new Set(head ? [head] : []),
      registeredHeads: new Set(),
      controller: new AbortController(),
      promise: Promise.resolve({ kind: 'stale' }),
    };
    state.latest = refresh;
    state.inflight.add(refresh);
    // Begin on a later microtask so simultaneous callers can join and register.
    refresh.promise = Promise.resolve()
      .then(() => this.#run(refresh))
      .catch(
        (): Outcome => ({
          kind: 'failed',
          upstream: { code: 'upstream_failure', retryable: true },
          detail: 'provider read failed',
        }),
      )
      .finally(() => {
        refresh.settled = true;
        state.inflight.delete(refresh);
        if (state.latest === refresh) state.latest = undefined;
      });
    return refresh;
  }

  async #run(refresh: Refresh): Promise<Outcome> {
    const { state, ctx } = refresh;
    if (state.revoked) return this.#revoked();
    const backoff = this.#backoffUntil(ctx);
    if (backoff !== undefined) {
      return this.#fail(state, this.#next(), {
        upstream: {
          code: 'upstream_rate_limited',
          retryable: true,
          retryAt: backoff,
        },
        detail: `provider rate limit until ${backoff.toISOString()}`,
      });
    }
    refresh.begun = true;
    refresh.registeredHeads = new Set(refresh.pendingHeads);
    const startSeq = this.#next();
    refresh.startSeq = startSeq;
    const fetchStartedAt = this.#now();

    let timer: ReturnType<typeof setTimeout> | undefined;
    let result:
      | { ok: true; facts: ForgePullRequestFacts }
      | { ok: false; error: unknown; timedOut?: boolean };
    try {
      const read = Promise.resolve().then(() =>
        ctx.source.getPullRequestFacts(ctx.prNumber, {
          signal: refresh.controller.signal,
        }),
      );
      // A read that loses the race must not surface as an unhandled rejection.
      read.catch(() => undefined);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          refresh.controller.abort();
          reject(new TimeoutMarker());
        }, this.#timeoutMs);
      });
      result = { ok: true, facts: await Promise.race([read, timeout]) };
    } catch (error) {
      result = {
        ok: false,
        error,
        timedOut: error instanceof TimeoutMarker,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const fetchedAt = this.#now();

    if (state.revoked || this.#keys.get(ctx.key) !== state) {
      return state.revoked ? this.#revoked() : { kind: 'stale' };
    }

    if (!result.ok) {
      if (result.timedOut) {
        return this.#fail(state, startSeq, {
          upstream: { code: 'refresh_timeout', retryable: true },
          detail: `provider read exceeded ${this.#timeoutMs}ms`,
        });
      }
      const mapped = upstreamFromError(
        result.error,
        this.#now(),
        this.#defaultBackoffMs,
        this.#maxBackoffMs,
      );
      if (
        mapped.upstream.code === 'upstream_rate_limited' &&
        mapped.upstream.retryAt
      ) {
        const key = sep(ctx.scope, ctx.provider);
        const now = this.#now();
        for (const [other, until] of this.#backoff) {
          if (until <= now) this.#backoff.delete(other);
        }
        this.#backoff.set(
          key,
          Math.max(
            this.#backoff.get(key) ?? 0,
            mapped.upstream.retryAt.getTime(),
          ),
        );
      }
      return this.#fail(state, startSeq, mapped);
    }

    const facts = result.facts;
    const identityProblem = this.#identityProblem(ctx, facts);
    if (identityProblem !== undefined) {
      return this.#fail(state, startSeq, {
        upstream: { code: 'upstream_invalid_response', retryable: false },
        detail: identityProblem,
      });
    }

    if (startSeq < state.fenceSeq) {
      // A newer read already finished. If it failed, so does this one.
      const failure = state.lastFailure;
      return failure !== undefined && failure.seq === state.fenceSeq
        ? { kind: 'failed', upstream: failure.upstream, detail: failure.detail }
        : { kind: 'stale' };
    }
    const ids = factIds(ctx.prNumber, facts);
    if (this.#hints.max(ctx.provider, ctx.repoKey, ids) > startSeq) {
      return { kind: 'stale' };
    }
    if (state.committedSeq !== undefined && state.committedSeq > startSeq) {
      // A newer read already committed; never overwrite it.
      return { kind: 'stale' };
    }

    const revision = this.#commitRevision(state, ctx, facts, startSeq, {
      fetchStartedAt,
      fetchedAt,
    });
    const settled = this.#isSettled(facts);
    const expiresAt =
      fetchStartedAt + (settled ? this.#ttlMs : this.#unsettledTtlMs);
    const entry: CacheEntry = {
      coordinatorId: this.coordinatorId,
      key: ctx.key,
      facts,
      revision,
      registeredHeads: [...refresh.registeredHeads],
      expiresAt,
    };
    try {
      await this.#cache.set(
        state.cacheKey,
        entry,
        Math.max(1, Math.ceil((expiresAt - this.#now()) / 1000)),
      );
    } catch {
      // Cache errors only cost a future miss.
    }
    if (state.revoked || this.#keys.get(ctx.key) !== state) {
      // Revoked or evicted while writing: never leave the entry behind.
      await this.#safeDelete(state.cacheKey);
      return state.revoked ? this.#revoked() : { kind: 'stale' };
    }
    return {
      kind: 'ok',
      facts,
      revision,
      registeredHeads: refresh.registeredHeads,
    };
  }

  #revokedParts(): [ForgeUpstreamBlocker, string] {
    return [
      { code: 'authorization_revoked', retryable: false },
      'authorization scope was revoked during the read',
    ];
  }

  #revoked(): Outcome {
    const [upstream, detail] = this.#revokedParts();
    return { kind: 'failed', upstream, detail };
  }

  /**
   * Records a failed read: advances the fence so no earlier read can commit or
   * be served, and drops the committed entry unless a newer read committed it.
   */
  #fail(
    state: KeyState,
    seq: number,
    failure: { upstream: ForgeUpstreamBlocker; detail: string },
  ): Outcome {
    if (seq >= state.fenceSeq) {
      state.fenceSeq = seq;
      state.lastFailure = { seq, ...failure };
    }
    if (state.committedSeq === undefined || state.committedSeq < seq) {
      state.committedSeq = undefined;
      void this.#safeDelete(state.cacheKey);
    }
    return { kind: 'failed', ...failure };
  }

  /** The failure that fenced a read begun at `seq`, if a failure did. */
  #fenceFailure(
    ctx: Context,
    seq: number,
  ): ForgePullRequestSnapshot | undefined {
    const state = this.#keys.get(ctx.key);
    const failure = state?.lastFailure;
    if (
      state === undefined ||
      failure === undefined ||
      seq >= state.fenceSeq ||
      failure.seq !== state.fenceSeq
    ) {
      return undefined;
    }
    return this.#failure(ctx, failure.upstream, failure.detail);
  }

  #identityProblem(
    ctx: Context,
    facts: ForgePullRequestFacts,
  ): string | undefined {
    if (typeof facts !== 'object' || facts === null) return 'facts missing';
    if (facts.provider !== ctx.provider) return 'facts provider mismatch';
    if (
      typeof facts.repository !== 'string' ||
      facts.repository.toLowerCase() !== ctx.repoKey
    ) {
      return 'facts repository mismatch';
    }
    if (
      typeof facts.pullRequest !== 'object' ||
      facts.pullRequest === null ||
      facts.pullRequest.number !== ctx.prNumber
    ) {
      return 'facts pull request mismatch';
    }
    return undefined;
  }

  #commitRevision(
    state: KeyState,
    ctx: Context,
    facts: ForgePullRequestFacts,
    startSeq: number,
    times: { fetchStartedAt: number; fetchedAt: number },
  ): Revision {
    const pr = facts.pullRequest;
    const previous = state.previous;
    let headContinuity: ForgeHeadContinuity = 'initial';
    if (previous !== undefined) {
      if (!sameSha(previous.headSha, pr.headSha)) {
        headContinuity = 'head_changed';
      } else {
        const ids = [prId(ctx.prNumber)];
        if (isText(pr.headRef)) ids.push(refId(pr.headRef));
        const changed =
          this.#headHints.max(ctx.provider, ctx.repoKey, ids) >
          previous.startSeq;
        headContinuity = changed ? 'possibly_changed' : 'no_change_observed';
      }
    }
    state.committedSeq = startSeq;
    state.fenceSeq = Math.max(state.fenceSeq, startSeq);
    state.previous = isText(pr.headSha)
      ? {
          headSha: pr.headSha,
          startSeq,
          ...(isText(pr.headRef) ? { headRef: pr.headRef } : {}),
          ...(isText(pr.baseRef) ? { baseRef: pr.baseRef } : {}),
        }
      : undefined;
    return {
      sequence: startSeq,
      ...times,
      headContinuity,
      ...(previous === undefined ? {} : { previousHeadSha: previous.headSha }),
    };
  }

  #isSettled(facts: ForgePullRequestFacts): boolean {
    const evaluation = evaluatePullRequestReadiness(facts);
    return (
      evaluation.status.mergeable !== 'unknown' &&
      evaluation.status.requiredChecksState !== 'pending' &&
      evaluation.status.requiredChecksState !== 'unknown'
    );
  }

  #recordCorrelation(
    c: ForgeEventCorrelation,
    seq: number,
    isPush: boolean,
  ): void {
    const provider = c.provider;
    switch (c.scope) {
      case 'none':
        return;
      case 'provider':
      case 'installation':
        this.#hints.recordProvider(provider, seq);
        this.#headHints.recordProvider(provider, seq);
        return;
      case 'repository': {
        const repo = (c.repository ?? '').toLowerCase();
        this.#hints.recordRepo(provider, repo, seq);
        this.#headHints.recordRepo(provider, repo, seq);
        return;
      }
      default: {
        const repo = (c.repository ?? '').toLowerCase();
        const ids = [
          ...c.pullRequestNumbers.map(prId),
          ...c.headShas.map(shaId),
          ...c.refs.map(refId),
        ];
        for (const id of ids) this.#hints.recordId(provider, repo, id, seq);
        // Head-continuity hints: explicit head edges, branch pushes, and a
        // head SHA for a tracked pull request other than its last-read head.
        if (c.headTransition !== undefined) {
          for (const n of c.pullRequestNumbers) {
            this.#headHints.recordId(provider, repo, prId(n), seq);
          }
        }
        if (isPush) {
          for (const ref of c.refs) {
            this.#headHints.recordId(provider, repo, refId(ref), seq);
          }
        }
        for (const state of this.#keys.values()) {
          if (
            state.ctx.provider !== provider ||
            state.ctx.repoKey !== repo ||
            !c.pullRequestNumbers.includes(state.ctx.prNumber) ||
            state.previous === undefined
          ) {
            continue;
          }
          const head = state.previous.headSha;
          if (c.headShas.some((sha) => !sameSha(sha, head))) {
            this.#headHints.recordId(
              provider,
              repo,
              prId(state.ctx.prNumber),
              seq,
            );
          }
        }
      }
    }
  }

  #affected(seq: number, scope?: string): ForgePullRequestStatusInput[] {
    const result = new Map<string, ForgePullRequestStatusInput>();
    for (const state of this.#keys.values()) {
      if (scope !== undefined && state.ctx.scope !== scope) continue;
      if (this.#partialHint(state) < seq) continue;
      const { provider, repository, repoKey, prNumber } = state.ctx;
      result.set(sep(provider, repoKey, prNumber), {
        forgeProvider: provider,
        repository,
        prNumber,
      });
    }
    return [...result.values()];
  }

  #snapshot(
    ctx: Context,
    facts: ForgePullRequestFacts,
    revision: Revision,
  ): ForgePullRequestSnapshot {
    const evaluation = evaluatePullRequestReadiness(facts, {
      ...(ctx.headSha === undefined ? {} : { headSha: ctx.headSha }),
    });
    const mismatch = evaluation.blockers.some(
      (b) => b.code === 'head_mismatch',
    );
    return {
      ...evaluation.status,
      forgeProvider: ctx.provider,
      repository: ctx.repository,
      prNumber: ctx.prNumber,
      ...(ctx.headSha === undefined ? {} : { requestedHeadSha: ctx.headSha }),
      ...(isText(facts.pullRequest.headSha)
        ? { headSha: facts.pullRequest.headSha }
        : {}),
      blockers: evaluation.blockers,
      requiredChecks: mismatch ? [] : evaluation.requiredChecks,
      ...(mismatch ? {} : cloneFacts(facts)),
      revision: {
        coordinatorId: this.coordinatorId,
        sequence: revision.sequence,
        fetchStartedAt: new Date(revision.fetchStartedAt),
        fetchedAt: new Date(revision.fetchedAt),
        headContinuity: revision.headContinuity,
        ...(revision.previousHeadSha === undefined
          ? {}
          : { previousHeadSha: revision.previousHeadSha }),
      },
    };
  }

  #failure(
    ctx: Context,
    upstream: ForgeUpstreamBlocker,
    detail: string,
  ): ForgePullRequestSnapshot {
    return {
      mergeable: 'unknown',
      mergeStateStatus: 'unknown',
      requiredChecksState: 'unknown',
      unresolvedReviewThreads: null,
      reviewsState: 'unknown',
      readyToMerge: false,
      blockerReason: `${upstream.code}: ${detail}`,
      forgeProvider: ctx.provider,
      repository: ctx.repository,
      prNumber: ctx.prNumber,
      ...(ctx.headSha === undefined ? {} : { requestedHeadSha: ctx.headSha }),
      blockers: [],
      requiredChecks: [],
      upstream,
    };
  }
}

class TimeoutMarker extends Error {}

function cloneFacts(
  facts: ForgePullRequestFacts,
): { facts: ForgePullRequestFacts } | Record<string, never> {
  try {
    return { facts: structuredClone(facts) };
  } catch {
    return {};
  }
}
