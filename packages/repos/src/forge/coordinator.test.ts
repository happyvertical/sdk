import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ForgeReadinessCache,
  ForgeReadinessCoordinator,
} from './coordinator.js';
import { ForgeError } from './errors.js';
import type {
  ForgePullRequestFacts,
  ForgeReadinessSource,
} from './readiness-types.js';
import type { ForgeEventEnvelope, ForgeObservation } from './types.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REPO = 'acme/widgets';

function facts(
  head: string,
  overrides: Partial<ForgePullRequestFacts> = {},
): ForgePullRequestFacts {
  return {
    provider: 'github',
    repository: REPO,
    pullRequest: {
      number: 7,
      state: 'open',
      merged: false,
      draft: false,
      headSha: head,
      headRef: 'feature',
      baseRef: 'main',
    },
    mergeability: { status: 'known', value: { mergeable: 'mergeable' } },
    requiredChecks: {
      status: 'known',
      value: {
        required: [{ context: 'ci' }],
        headChecks: [
          {
            id: '1',
            source: 'check_run',
            name: 'ci',
            headSha: head,
            state: 'success',
          },
        ],
      },
    },
    reviewThreads: {
      status: 'known',
      value: { total: 0, unresolved: 0, unresolvedIds: [] },
    },
    reviews: {
      status: 'known',
      value: { state: 'approved', approvals: 1, changesRequested: 0 },
    },
    ...overrides,
  };
}

interface Pending {
  resolve(value: ForgePullRequestFacts): void;
  reject(error: unknown): void;
  signal?: AbortSignal;
}

/** Source whose reads stay pending until the test settles them. */
function controlledSource(repository = REPO) {
  const calls: Pending[] = [];
  const source: ForgeReadinessSource & { calls: Pending[] } = {
    provider: 'github',
    repository,
    calls,
    getPullRequestFacts: vi.fn(
      (_n: number, options?: { signal?: AbortSignal }) =>
        new Promise<ForgePullRequestFacts>((resolve, reject) => {
          calls.push({ resolve, reject, signal: options?.signal });
        }),
    ),
  };
  return source;
}

/** Source that answers immediately from a mutable head. */
function liveSource(initial: string) {
  const state = { head: initial, error: undefined as unknown };
  const source = {
    provider: 'github',
    repository: REPO,
    state,
    getPullRequestFacts: vi.fn(async () => {
      if (state.error !== undefined) throw state.error;
      return facts(state.head);
    }),
  };
  return source;
}

/** Drains every pending microtask (no timers involved). */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function envelope(
  observation: ForgeObservation,
  deliveryId = Math.random().toString(36),
): ForgeEventEnvelope {
  return {
    provider: 'github',
    deliveryId,
    event: 'x',
    receivedAt: new Date(),
    repository: { owner: 'acme', name: 'widgets', fullName: REPO },
    observation,
    raw: { token: 'never-copied' },
  };
}

const prRef = (head: string) => ({
  number: 7,
  state: 'open' as const,
  headSha: head,
  headRef: 'feature',
  baseRef: 'main',
});

const synchronize = (before: string, after: string, id?: string) =>
  envelope(
    {
      kind: 'pull_request',
      pullRequest: prRef(after),
      headTransition: { beforeSha: before, afterSha: after },
    },
    id,
  );

const statusEvent = (sha: string) =>
  envelope({
    kind: 'status',
    status: { id: 's', sha, state: 'success', context: 'ci' },
  });

function request(
  source: ForgeReadinessSource,
  headSha?: string,
  scope = 'tenant-1',
) {
  return {
    authorizationScope: scope,
    source,
    input: {
      forgeProvider: 'github',
      repository: REPO,
      prNumber: 7,
      ...(headSha === undefined ? {} : { headSha }),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ForgeReadinessCoordinator validation', () => {
  it('rejects mismatched authority and invalid input', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await expect(
      coordinator.getPullRequestStatus({
        ...request(source),
        source: { ...source, repository: 'acme/other' },
      }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_MISMATCH' });
    await expect(
      coordinator.getPullRequestStatus({
        ...request(source),
        source: { ...source, provider: 'forgejo' },
      }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_MISMATCH' });
    await expect(
      coordinator.getPullRequestStatus(request(source, undefined, '')),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      coordinator.getPullRequestStatus({
        ...request(source),
        input: { ...request(source).input, prNumber: 1.5 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(source.getPullRequestFacts).not.toHaveBeenCalled();
  });

  it('accepts a case-different repository binding', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = { ...liveSource(A), repository: 'ACME/Widgets' };
    const snapshot = await coordinator.getPullRequestStatus(request(source));
    expect(snapshot.readyToMerge).toBe(true);
  });

  it('fails closed on facts for another pull request and does not cache', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    source.getPullRequestFacts.mockResolvedValueOnce(
      facts(A, { repository: 'acme/other' }),
    );
    const snapshot = await coordinator.getPullRequestStatus(request(source));
    expect(snapshot).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'upstream_invalid_response' },
    });
    expect(snapshot.facts).toBeUndefined();
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
  });
});

describe('ForgeReadinessCoordinator coalescing and caching', () => {
  it('serves simultaneous watchers from one provider read', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const reads = [
      coordinator.getPullRequestStatus(request(source)),
      coordinator.getPullRequestStatus(request(source, A)),
      coordinator.getPullRequestStatus(request(source, A.toUpperCase())),
      coordinator.getPullRequestStatus(request(source, B)),
    ];
    await flush();
    expect(source.calls).toHaveLength(1);
    source.calls[0]?.resolve(facts(A));
    const [plain, exact, upper, other] = await Promise.all(reads);
    expect(source.calls).toHaveLength(1);
    expect(plain.readyToMerge).toBe(true);
    expect(exact.readyToMerge).toBe(true);
    expect(upper.readyToMerge).toBe(true);
    // B was registered when the read began, so its mismatch is authoritative.
    expect(other).toMatchObject({
      readyToMerge: false,
      reviewsState: 'unknown',
      requiredChecksState: 'unknown',
      headSha: A,
    });
    expect(other.blockerReason).toMatch(/^head_mismatch/);
    expect(other.facts).toBeUndefined();
    expect(plain.revision?.headContinuity).toBe('initial');
  });

  it('serves later reads from cache until the TTL expires', async () => {
    let now = 1_000_000;
    const coordinator = new ForgeReadinessCoordinator({ now: () => now });
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    await coordinator.getPullRequestStatus(request(source, A));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(1);
    now += 30_001;
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
  });

  it('uses the short TTL while checks are pending', async () => {
    let now = 1_000_000;
    const coordinator = new ForgeReadinessCoordinator({ now: () => now });
    const source = liveSource(A);
    source.getPullRequestFacts.mockResolvedValue(
      facts(A, {
        mergeability: { status: 'known', value: { mergeable: 'unknown' } },
      }),
    );
    await coordinator.getPullRequestStatus(request(source));
    now += 5_001;
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
  });

  it('isolates authorization scopes', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const one = controlledSource();
    const two = controlledSource();
    const first = coordinator.getPullRequestStatus(request(one, A, 'tenant-1'));
    const second = coordinator.getPullRequestStatus(
      request(two, A, 'tenant-2'),
    );
    await flush();
    expect(one.calls).toHaveLength(1);
    expect(two.calls).toHaveLength(1);
    one.calls[0]?.resolve(facts(A));
    two.calls[0]?.reject(
      new ForgeError('denied', 'AUTHENTICATION_FAILED', { status: 401 }),
    );
    expect((await first).readyToMerge).toBe(true);
    expect(await second).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'upstream_authentication_failed' },
    });
    // Tenant 2 never sees tenant 1's cached ready snapshot.
    const again = coordinator.getPullRequestStatus(request(two, A, 'tenant-2'));
    await flush();
    expect(two.calls).toHaveLength(2);
    two.calls[1]?.resolve(facts(A));
    await again;
  });

  it('ignores cache entries it did not write and survives cache errors', async () => {
    const store = new Map<string, unknown>();
    // A shared store that answers every key with the first entry written.
    const cache: ForgeReadinessCache = {
      async get<T>() {
        return [...store.values()][0] as T;
      },
      async set(key, value) {
        store.set(key, value);
      },
      async delete(key) {
        return store.delete(key);
      },
    };
    const poisoner = new ForgeReadinessCoordinator({ cache });
    await poisoner.getPullRequestStatus(request(liveSource(A)));
    const victim = new ForgeReadinessCoordinator({ cache });
    const fresh = liveSource(B);
    expect((await victim.getPullRequestStatus(request(fresh))).headSha).toBe(B);
    // The poisoned entry (head A, other coordinator) is a miss, not an answer.
    const second = await victim.getPullRequestStatus(request(fresh));
    expect(second.headSha).toBe(B);
    expect(fresh.getPullRequestFacts).toHaveBeenCalledTimes(2);

    const broken = new ForgeReadinessCoordinator({
      cache: {
        get: () => Promise.reject(new Error('down')),
        set: () => Promise.reject(new Error('down')),
        delete: () => Promise.reject(new Error('down')),
      },
    });
    const live = liveSource(A);
    expect(
      (await broken.getPullRequestStatus(request(live))).readyToMerge,
    ).toBe(true);
    expect(
      (await broken.getPullRequestStatus(request(live))).readyToMerge,
    ).toBe(true);
  });

  it('round-trips JSON-serializing caches', async () => {
    const store = new Map<string, string>();
    const cache: ForgeReadinessCache = {
      async get<T>(key: string) {
        const value = store.get(key);
        return value === undefined ? undefined : (JSON.parse(value) as T);
      },
      async set(key, value) {
        expect(key).toMatch(/^[a-z0-9-]+$/);
        store.set(key, JSON.stringify(value));
      },
      async delete(key) {
        return store.delete(key);
      },
    };
    const coordinator = new ForgeReadinessCoordinator({ cache });
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    const cached = await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(1);
    expect(cached.readyToMerge).toBe(true);
  });

  it('a stale watcher does not cache-bust repeatedly', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(B);
    await coordinator.getPullRequestStatus(request(source));
    // Caller still holds old head A: one confirming read, then cache.
    const first = await coordinator.getPullRequestStatus(request(source, A));
    expect(first.blockerReason).toMatch(/^head_mismatch/);
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) {
      await coordinator.getPullRequestStatus(request(source, A));
    }
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
  });

  it('re-reads once when the requested head is newer than the cache', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    source.state.head = B; // the synchronize delivery was lost
    const snapshot = await coordinator.getPullRequestStatus(request(source, B));
    expect(snapshot.readyToMerge).toBe(true);
    expect(snapshot.revision?.headContinuity).toBe('head_changed');
    expect(snapshot.revision?.previousHeadSha).toBe(A);
  });
});

describe('ForgeReadinessCoordinator fencing', () => {
  it('a stale in-flight response cannot overwrite a newer head', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source));
    await flush();
    coordinator.observe(synchronize(A, B));
    // The first read (begun before the push) answers with the old head.
    source.calls[0]?.resolve(facts(A));
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(B));
    const snapshot = await watcher;
    expect(snapshot.headSha).toBe(B);
    // Nothing about A was cached.
    const cached = await coordinator.getPullRequestStatus(request(source, B));
    expect(cached.readyToMerge).toBe(true);
    expect(source.calls).toHaveLength(2);
  });

  it('an older read finishing last never replaces a newer committed read', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const old = coordinator.getPullRequestStatus(request(source));
    await flush();
    const forced = coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(B));
    expect((await forced).headSha).toBe(B);
    source.calls[0]?.resolve(facts(A));
    expect((await old).headSha).toBe(B);
    expect(
      (await coordinator.getPullRequestStatus(request(source))).headSha,
    ).toBe(B);
    expect(source.calls).toHaveLength(2);
  });

  it('fails closed as superseded after bounded attempts', async () => {
    const coordinator = new ForgeReadinessCoordinator({ maxAttempts: 3 });
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source));
    for (let i = 0; i < 3; i++) {
      await flush();
      coordinator.observe(statusEvent(A));
      source.calls[i]?.resolve(facts(A));
    }
    const snapshot = await watcher;
    expect(source.calls).toHaveLength(3);
    expect(snapshot).toMatchObject({
      readyToMerge: false,
      mergeable: 'unknown',
      upstream: { code: 'superseded', retryable: true },
    });
    expect(snapshot.blockerReason).toMatch(/^superseded/);
  });

  it('a status for the head during the first read forces a re-read', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source));
    await flush();
    coordinator.observe(statusEvent(A.toUpperCase()));
    source.calls[0]?.resolve(facts(A));
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    expect((await watcher).readyToMerge).toBe(true);
  });

  it('a status for an unrelated revision does not invalidate', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    const result = coordinator.observe(statusEvent('c'.repeat(40)));
    expect(result.affected).toEqual([]);
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(1);
  });

  it('a push to the base branch invalidates', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    const result = coordinator.observe(
      envelope({
        kind: 'push',
        ref: 'refs/heads/main',
        beforeSha: 'c'.repeat(40),
        afterSha: 'd'.repeat(40),
      }),
    );
    expect(result.affected).toEqual([
      { forgeProvider: 'github', repository: REPO, prNumber: 7 },
    ]);
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
  });

  it('head transitions invalidate and report continuity', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    coordinator.observe(synchronize(A, B));
    source.state.head = B;
    const moved = await coordinator.getPullRequestStatus(request(source));
    expect(moved.revision?.headContinuity).toBe('head_changed');
    coordinator.observe(statusEvent(B));
    const same = await coordinator.getPullRequestStatus(request(source));
    expect(same.revision?.headContinuity).toBe('no_change_observed');
  });

  it.each([
    ['in order', [synchronize(A, B), synchronize(B, A)]],
    ['reversed', [synchronize(B, A), synchronize(A, B)]],
  ])('A->B->A delivered %s reconciles to the provider', async (_n, events) => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    const first = await coordinator.getPullRequestStatus(request(source, A));
    expect(first.readyToMerge).toBe(true);
    source.state.head = B;
    source.state.head = A; // force-pushed back before either delivery
    for (const event of events) coordinator.observe(event);
    const after = await coordinator.getPullRequestStatus(request(source, A));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
    expect(after.readyToMerge).toBe(true);
    expect(after.revision?.headContinuity).toBe('possibly_changed');
    // A watcher still on B gets an authoritative mismatch, never B's facts.
    const onB = await coordinator.getPullRequestStatus(request(source, B));
    expect(onB.blockerReason).toMatch(/^head_mismatch/);
  });

  it('A->B->A with a stale in-flight read of A', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source, B));
    await flush();
    coordinator.observe(synchronize(A, B));
    coordinator.observe(synchronize(B, A));
    source.calls[0]?.resolve(facts(A)); // began before both deliveries
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    const snapshot = await watcher;
    expect(snapshot.headSha).toBe(A);
    expect(snapshot.blockerReason).toMatch(/^head_mismatch/);
  });

  it('ignores duplicate deliveries and treats concurrent ones as hints', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    await coordinator.getPullRequestStatus(request(source));
    const first = coordinator.observe(synchronize(A, B, 'same'));
    const again = coordinator.observe(synchronize(A, B, 'same'));
    expect(first.duplicate).toBe(false);
    expect(first.affected).toHaveLength(1);
    expect(again).toMatchObject({ duplicate: true, affected: [] });
    // Same delivery id for another scope is not a duplicate.
    expect(
      coordinator.observe(synchronize(A, B, 'same'), {
        authorizationScope: 'tenant-2',
      }).duplicate,
    ).toBe(false);
    // Delayed delivery describing an older edge still only invalidates.
    source.state.head = B;
    await coordinator.getPullRequestStatus(request(source));
    const delayed = envelope({
      kind: 'pull_request',
      pullRequest: prRef(A),
    });
    delayed.occurredAt = new Date('2020-01-01T00:00:00Z');
    coordinator.observe(delayed);
    const snapshot = await coordinator.getPullRequestStatus(request(source));
    expect(snapshot.headSha).toBe(B);
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(3);
  });

  it('explicit invalidation and forced refresh share one read', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const forced = [1, 2, 3].map(() =>
      coordinator.getPullRequestStatus({ ...request(source), refresh: true }),
    );
    await flush();
    expect(source.calls).toHaveLength(1);
    source.calls[0]?.resolve(facts(A));
    await Promise.all(forced);
    // A forced read never accepts the cache from before the call.
    const reconcile = coordinator.reconcile(request(source));
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    await reconcile;
    expect(
      coordinator.invalidate({
        forgeProvider: 'github',
        repository: 'ACME/widgets',
        prNumber: 7,
      }),
    ).toHaveLength(1);
    const read = coordinator.getPullRequestStatus(request(source));
    await flush();
    expect(source.calls).toHaveLength(3);
    source.calls[2]?.resolve(facts(A));
    await read;
  });

  it('forget fences in-flight reads and drops cached state', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source));
    await flush();
    await coordinator.forget('tenant-1');
    expect(source.calls[0]?.signal?.aborted).toBe(true);
    source.calls[0]?.resolve(facts(A));
    expect(await watcher).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'authorization_revoked' },
    });
    const next = coordinator.getPullRequestStatus(request(source));
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    expect((await next).readyToMerge).toBe(true);
  });
});

describe('ForgeReadinessCoordinator upstream failures', () => {
  it('backs off on rate limits without calling the provider', async () => {
    let now = 1_000_000;
    const coordinator = new ForgeReadinessCoordinator({ now: () => now });
    const source = liveSource(A);
    source.state.error = new ForgeError('slow down', 'RATE_LIMITED', {
      requestId: 'req-1',
      rateLimit: { retryAfterMs: 10_000 },
      retryable: true,
    });
    const limited = await coordinator.getPullRequestStatus(request(source));
    expect(limited).toMatchObject({
      readyToMerge: false,
      mergeable: 'unknown',
      unresolvedReviewThreads: null,
      upstream: {
        code: 'upstream_rate_limited',
        requestId: 'req-1',
        retryAt: new Date(now + 10_000),
      },
    });
    expect(limited.blockerReason).toMatch(/^upstream_rate_limited: /);
    expect(JSON.stringify(limited)).not.toContain('never-copied');
    source.state.error = undefined;
    await coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    coordinator.invalidate();
    await coordinator.getPullRequestStatus(request(source));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(1);
    // Other scopes are not throttled by this scope's backoff.
    await coordinator.getPullRequestStatus(request(source, A, 'tenant-2'));
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(2);
    now += 10_000;
    expect(
      (await coordinator.getPullRequestStatus(request(source))).readyToMerge,
    ).toBe(true);
  });

  it('an upstream error after a ready snapshot is not ready', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    expect(
      (await coordinator.getPullRequestStatus(request(source))).readyToMerge,
    ).toBe(true);
    source.state.error = new ForgeError('boom', 'PROVIDER_ERROR', {
      status: 502,
      retryable: true,
    });
    const failed = await coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    expect(failed).toMatchObject({
      readyToMerge: false,
      blockerReason: 'upstream_failure: PROVIDER_ERROR (502)',
      upstream: { code: 'upstream_failure', retryable: true, status: 502 },
    });
    // The earlier ready snapshot is not resurrected either.
    const after = await coordinator.getPullRequestStatus(request(source));
    expect(after.readyToMerge).toBe(false);
    expect(source.getPullRequestFacts).toHaveBeenCalledTimes(3);
  });

  it('maps non-forge errors without leaking their messages', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = liveSource(A);
    source.state.error = new Error('https://x-access-token:ghs_secret@host');
    const snapshot = await coordinator.getPullRequestStatus(request(source));
    expect(snapshot.blockerReason).toBe(
      'upstream_failure: provider read failed',
    );
    expect(JSON.stringify(snapshot)).not.toContain('ghs_secret');
  });

  it('times out a hung provider read', async () => {
    vi.useFakeTimers();
    const coordinator = new ForgeReadinessCoordinator({
      refreshTimeoutMs: 1_000,
    });
    const source = controlledSource();
    const watcher = coordinator.getPullRequestStatus(request(source));
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await watcher).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'refresh_timeout' },
    });
    expect(source.calls[0]?.signal?.aborted).toBe(true);
    // A late answer is ignored and nothing is cached.
    source.calls[0]?.resolve(facts(A));
    const next = coordinator.getPullRequestStatus(request(source));
    await vi.advanceTimersByTimeAsync(0);
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    expect((await next).readyToMerge).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ForgeReadinessCoordinator failure fencing', () => {
  const failures: [string, (call: Pending) => void][] = [
    [
      'authentication failure',
      (c) => c.reject(new ForgeError('no', 'AUTHENTICATION_FAILED')),
    ],
    ['not found', (c) => c.reject(new ForgeError('no', 'NOT_FOUND'))],
    [
      'rate limit',
      (c) =>
        c.reject(
          new ForgeError('slow', 'RATE_LIMITED', {
            rateLimit: { retryAfterMs: 60_000 },
          }),
        ),
    ],
    [
      'provider 5xx',
      (c) =>
        c.reject(
          new ForgeError('boom', 'PROVIDER_ERROR', {
            status: 502,
            retryable: true,
          }),
        ),
    ],
    [
      'transport error',
      (c) => c.reject(new ForgeError('down', 'TRANSPORT_ERROR')),
    ],
    [
      'identity mismatch',
      (c) => c.resolve(facts(A, { repository: 'acme/other' })),
    ],
  ];

  it.each(
    failures,
  )('a newer failed read (%s) fences an older in-flight read', async (_name, fail) => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const slow = coordinator.getPullRequestStatus(request(source));
    await flush();
    const forced = coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    await flush();
    expect(source.calls).toHaveLength(2);
    fail(source.calls[1] as Pending);
    expect((await forced).readyToMerge).toBe(false);
    // The older read now answers "ready"; it must not be served or cached.
    source.calls[0]?.resolve(facts(A));
    const old = await slow;
    expect(old.readyToMerge).toBe(false);
    expect(old.upstream).toBeDefined();
    const later = coordinator.getPullRequestStatus(request(source));
    await flush();
    if (source.calls.length === 3) source.calls[2]?.resolve(facts(B));
    const snapshot = await later;
    expect(snapshot.headSha).not.toBe(A);
    expect(source.calls.length).toBeLessThanOrEqual(3);
  });

  it('R1 (A) cannot commit over R2 (B) after R3 fails', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const source = controlledSource();
    const r1 = coordinator.getPullRequestStatus(request(source));
    await flush();
    const r2 = coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    await flush();
    source.calls[1]?.resolve(facts(B));
    expect((await r2).headSha).toBe(B);
    const r3 = coordinator.getPullRequestStatus({
      ...request(source),
      refresh: true,
    });
    await flush();
    source.calls[2]?.reject(
      new ForgeError('boom', 'PROVIDER_ERROR', { status: 503 }),
    );
    expect((await r3).readyToMerge).toBe(false);
    source.calls[0]?.resolve(facts(A));
    const old = await r1;
    expect(old.readyToMerge).toBe(false);
    expect(old.headSha).toBeUndefined();
    const next = coordinator.getPullRequestStatus(request(source));
    await flush();
    expect(source.calls).toHaveLength(4);
    source.calls[3]?.resolve(facts(B));
    const snapshot = await next;
    // Continuity is measured against B, never the regressed A.
    expect(snapshot.revision?.previousHeadSha).toBe(B);
    expect(snapshot.revision?.headContinuity).toBe('no_change_observed');
  });
});

describe('ForgeReadinessCoordinator revocation during cache I/O', () => {
  function gatedCache() {
    const store = new Map<string, unknown>();
    const gates = {
      get: undefined as Promise<void> | undefined,
      set: undefined as Promise<void> | undefined,
    };
    const cache: ForgeReadinessCache = {
      async get<T>(key: string) {
        if (gates.get) await gates.get;
        return store.get(key) as T | undefined;
      },
      async set(key, value) {
        if (gates.set) await gates.set;
        store.set(key, value);
      },
      async delete(key) {
        return store.delete(key);
      },
    };
    return { cache, store, gates };
  }

  function gate() {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  it('forget during cache.set fences the read and removes the entry', async () => {
    const { cache, store, gates } = gatedCache();
    const coordinator = new ForgeReadinessCoordinator({ cache });
    const source = controlledSource();
    const setGate = gate();
    gates.set = setGate.promise;
    const watcher = coordinator.getPullRequestStatus(request(source));
    await flush();
    source.calls[0]?.resolve(facts(A));
    await flush(); // now suspended inside cache.set
    await coordinator.forget('tenant-1');
    setGate.open();
    expect(await watcher).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'authorization_revoked' },
    });
    expect(source.calls).toHaveLength(1);
    expect(store.size).toBe(0);
    // A request admitted after forget works normally.
    gates.set = undefined;
    const next = coordinator.getPullRequestStatus(request(source));
    await flush();
    source.calls[1]?.resolve(facts(A));
    expect((await next).readyToMerge).toBe(true);
  });

  it('forget during cache.get fences the read', async () => {
    const { cache, gates } = gatedCache();
    const coordinator = new ForgeReadinessCoordinator({ cache });
    const source = controlledSource();
    const first = coordinator.getPullRequestStatus(request(source));
    await flush();
    source.calls[0]?.resolve(facts(A));
    expect((await first).readyToMerge).toBe(true);
    const getGate = gate();
    gates.get = getGate.promise;
    const watcher = coordinator.getPullRequestStatus(request(source));
    await flush(); // suspended inside cache.get
    await coordinator.forget('tenant-1');
    getGate.open();
    expect(await watcher).toMatchObject({
      readyToMerge: false,
      upstream: { code: 'authorization_revoked' },
    });
    expect(source.calls).toHaveLength(1);
    gates.get = undefined;
    const next = coordinator.getPullRequestStatus(request(source));
    await flush();
    expect(source.calls).toHaveLength(2);
    source.calls[1]?.resolve(facts(A));
    expect((await next).readyToMerge).toBe(true);
  });
});
