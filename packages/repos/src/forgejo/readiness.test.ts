import { describe, expect, it } from 'vitest';
import { ForgeError } from '../forge/errors.js';
import { evaluatePullRequestReadiness } from '../forge/readiness.js';
import { ForgejoForgeProvider } from './forge.js';
import { ForgejoTransport } from './transport.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const OLD = 'd'.repeat(40);

type Json = Record<string, unknown>;

function pull(overrides: Json = {}, head = HEAD): Json {
  return {
    id: 900,
    number: 7,
    state: 'open',
    merged: false,
    draft: false,
    mergeable: true,
    merge_base: BASE,
    html_url: 'https://forge.test/o/r/pulls/7',
    head: { ref: 'feature', label: 'feature', sha: head },
    base: {
      ref: 'release/v1',
      label: 'release/v1',
      sha: BASE,
      repo: { full_name: 'o/r', archived: false },
    },
    ...overrides,
  };
}

function branch(overrides: Json = {}): Json {
  return {
    name: 'release/v1',
    protected: true,
    required_approvals: 1,
    enable_status_check: true,
    status_check_contexts: ['ci/build'],
    effective_branch_protection_name: 'release/*',
    ...overrides,
  };
}

function rule(overrides: Json = {}): Json {
  return {
    rule_name: 'release/*',
    enable_status_check: true,
    status_check_contexts: ['ci/build'],
    required_approvals: 1,
    block_on_rejected_reviews: true,
    block_on_official_review_requests: false,
    block_on_outdated_branch: true,
    ignore_stale_approvals: false,
    require_signed_commits: false,
    protected_file_patterns: '',
    ...overrides,
  };
}

function status(id: number, state: string, context = 'ci/build'): Json {
  // Forgejo serializes the state as `status`.
  return { id, status: state, context, created_at: '2026-01-01T00:00:00Z' };
}

function review(id: number, overrides: Json = {}): Json {
  return {
    id,
    state: 'APPROVED',
    official: true,
    dismissed: false,
    stale: false,
    comments_count: 0,
    user: { id: 11, login: 'reviewer' },
    ...overrides,
  };
}

function comment(id: number, overrides: Json = {}): Json {
  return {
    id,
    path: 'src/a.ts',
    position: 4,
    original_position: 0,
    extra_lines_count: 0,
    commit_id: HEAD,
    resolver: null,
    created_at: `2026-01-01T00:00:${String(id % 60).padStart(2, '0')}Z`,
    ...overrides,
  };
}

interface Scenario {
  pulls?: Json[];
  branch?: Json | number;
  rules?: Json[] | number;
  statuses?: Json[] | number;
  reviews?: Json[] | number;
  comments?: Record<number, Json[] | number>;
  dependencies?: Json[] | number;
  /** Server-side page size cap. */
  pageSize?: number;
  totals?: { statuses?: number; reviews?: number };
  maxPages?: number;
}

function forgejo(scenario: Scenario = {}) {
  const requests: string[] = [];
  let pullReads = 0;
  const json = (data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status: 200, headers });
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1/repos/o/r', '');
    requests.push(path);
    const answer = (
      value: Json | Json[] | number,
      total?: number,
    ): Response => {
      if (typeof value === 'number') {
        return new Response(JSON.stringify({ message: 'nope' }), {
          status: value,
          headers: value === 429 ? { 'retry-after': '30' } : {},
        });
      }
      if (!Array.isArray(value)) return json(value);
      const page = Number(url.searchParams.get('page') ?? '0');
      if (page === 0) return json(value);
      const size = scenario.pageSize ?? 50;
      return json(
        value.slice((page - 1) * size, page * size),
        total === undefined ? {} : { 'x-total-count': String(total) },
      );
    };
    if (path === '/pulls/7') {
      const pulls = scenario.pulls ?? [pull()];
      const value = pulls[Math.min(pullReads, pulls.length - 1)] as Json;
      pullReads += 1;
      return json(value);
    }
    if (path === '/branches/release/v1') {
      return answer(scenario.branch ?? branch());
    }
    if (path === '/branch_protections') {
      return answer(scenario.rules ?? [rule()]);
    }
    if (path.startsWith('/statuses/')) {
      const value = scenario.statuses ?? [status(1, 'success')];
      return answer(
        value,
        scenario.totals?.statuses ??
          (Array.isArray(value) ? value.length : undefined),
      );
    }
    if (path === '/pulls/7/reviews') {
      return answer(scenario.reviews ?? [review(1)], scenario.totals?.reviews);
    }
    const comments = /^\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(path);
    if (comments) {
      return answer(scenario.comments?.[Number(comments[1])] ?? []);
    }
    if (path === '/issues/7/dependencies') {
      return answer(scenario.dependencies ?? 404);
    }
    return answer(404);
  };
  const provider = new ForgejoForgeProvider({
    owner: 'o',
    repo: 'r',
    maxPages: scenario.maxPages,
    transport: new ForgejoTransport({
      token: 'secret',
      baseUrl: 'https://forge.test/api/v1',
      fetch: fetch as typeof globalThis.fetch,
    }),
  });
  return { provider, requests };
}

async function evaluate(scenario: Scenario = {}) {
  const { provider } = forgejo(scenario);
  const facts = await provider.getPullRequestFacts(7);
  return { facts, ...evaluatePullRequestReadiness(facts) };
}

describe('Forgejo readiness facts', () => {
  it('reports a satisfied protected pull request as ready', async () => {
    const result = await evaluate();
    expect(result.facts.pullRequest).toMatchObject({
      number: 7,
      headSha: HEAD,
      headRef: 'feature',
      baseRef: 'release/v1',
    });
    expect(result.facts.mergeability).toEqual({
      status: 'known',
      value: { mergeable: 'mergeable', behind: false },
    });
    expect(result.status).toEqual({
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      requiredChecksState: 'success',
      unresolvedReviewThreads: 0,
      reviewsState: 'approved',
      readyToMerge: true,
    });
  });

  it('is ready on an unprotected branch without requirements', async () => {
    const result = await evaluate({
      branch: branch({
        protected: false,
        enable_status_check: false,
        required_approvals: 0,
        status_check_contexts: [],
      }),
      reviews: [],
      statuses: [],
    });
    expect(result.status.requiredChecksState).toBe('none');
    expect(result.status.reviewsState).toBe('not_required');
    expect(result.status.readyToMerge).toBe(true);
  });

  it.each([
    403, 404,
  ])('is never ready when the branch answers %i', async (code) => {
    const result = await evaluate({ branch: code });
    expect(result.facts.mergeability.status).toBe('unknown');
    expect(result.facts.requiredChecks.status).toBe('unknown');
    expect(result.facts.reviews.status).toBe('unknown');
    expect(result.status.readyToMerge).toBe(false);
  });

  it.each([
    [
      'without admin access',
      { branch: branch({ effective_branch_protection_name: '' }) },
    ],
    ['when rules are forbidden', { rules: 403 }],
    ['when the rule is missing', { rules: [] }],
    ['when the rule is malformed', { rules: [{ rule_name: 'release/*' }] }],
    [
      'with protected file patterns',
      { rules: [rule({ protected_file_patterns: '*.lock' })] },
    ],
    [
      'with required signatures',
      { rules: [rule({ require_signed_commits: true })] },
    ],
    ['with an open dependency', { dependencies: [{ state: 'open' }] }],
    ['when dependencies are forbidden', { dependencies: 403 }],
  ] satisfies [
    string,
    Scenario,
  ][])('keeps mergeability unknown %s', async (_name, scenario) => {
    const result = await evaluate(scenario);
    expect(result.facts.mergeability.status).toBe('unknown');
    expect(result.facts.requiredChecks.status).toBe('known');
    expect(result.status.readyToMerge).toBe(false);
  });

  it('treats only disabled dependencies as having none', async () => {
    const open = await evaluate({ dependencies: [{ state: 'open' }] });
    expect(open.facts.mergeability).toEqual({
      status: 'unknown',
      reason: 'pull request has open dependencies',
    });
    const disabled = await evaluate({ dependencies: 404 });
    expect(disabled.status.readyToMerge).toBe(true);
  });

  it('allows closed dependencies', async () => {
    const result = await evaluate({ dependencies: [{ state: 'closed' }] });
    expect(result.status.readyToMerge).toBe(true);
  });

  it('never reports a conflict or a provider merge state', async () => {
    const result = await evaluate({ pulls: [pull({ mergeable: false })] });
    expect(result.facts.mergeability).toEqual({
      status: 'known',
      value: { mergeable: 'unknown', behind: false },
    });
    expect(result.status.readyToMerge).toBe(false);
  });

  it('reports behind only when protection blocks outdated heads', async () => {
    const pulls = [pull({ merge_base: OLD })];
    expect((await evaluate({ pulls })).status.mergeStateStatus).toBe('behind');
    const allowed = await evaluate({
      pulls,
      rules: [rule({ block_on_outdated_branch: false })],
    });
    expect(allowed.status.readyToMerge).toBe(true);
    const missing = await evaluate({ pulls: [pull({ merge_base: '' })] });
    expect(missing.facts.mergeability.status).toBe('unknown');
  });

  it('carries the draft flag', async () => {
    const result = await evaluate({ pulls: [pull({ draft: true })] });
    expect(result.status.mergeStateStatus).toBe('draft');
    expect(result.status.readyToMerge).toBe(false);
  });

  it.each([
    ['success', 'success'],
    ['skipped', 'success'],
    ['pending', 'pending'],
    ['warning', 'failure'],
    ['failure', 'failure'],
    ['error', 'failure'],
    ['mystery', 'pending'],
  ])('maps a required %s status to %s', async (state, expected) => {
    const result = await evaluate({ statuses: [status(1, state)] });
    expect(result.status.requiredChecksState).toBe(expected);
  });

  it('uses the newest status per context across capped pages', async () => {
    const result = await evaluate({
      pageSize: 1,
      statuses: [
        status(1, 'failure'),
        status(2, 'pending'),
        status(10, 'success'),
      ],
    });
    expect(result.status.requiredChecksState).toBe('success');
  });

  it('matches required contexts as globs', async () => {
    const glob = {
      branch: branch({ status_check_contexts: ['ci/*'] }),
      rules: [rule({ status_check_contexts: ['ci/*'] })],
    };
    const result = await evaluate({
      ...glob,
      statuses: [
        status(1, 'success', 'ci/build / unit (push)'),
        status(2, 'failure', 'ci/lint'),
      ],
    });
    expect(result.status.requiredChecksState).toBe('failure');
    const none = await evaluate({ ...glob, statuses: [] });
    expect(none.status.requiredChecksState).toBe('pending');
  });

  it('fails closed on glob syntax it cannot reproduce', async () => {
    const result = await evaluate({
      branch: branch({ status_check_contexts: ['ci/{build,lint}'] }),
    });
    expect(result.facts.requiredChecks.status).toBe('unknown');
    expect(result.status.readyToMerge).toBe(false);
  });

  it.each([
    ['no statuses', [], 'pending'],
    ['only skipped statuses', [status(1, 'skipped')], 'pending'],
    [
      'a success beside a skip',
      [status(1, 'skipped'), status(2, 'success', 'x')],
      'success',
    ],
    [
      'any failure',
      [status(1, 'success'), status(2, 'warning', 'x')],
      'failure',
    ],
  ] satisfies [
    string,
    Json[],
    string,
  ][])('requires every status when no context is named: %s', async (_name, statuses, expected) => {
    const result = await evaluate({
      // Go encodes an empty list as null.
      branch: branch({ status_check_contexts: null }),
      rules: [rule({ status_check_contexts: null })],
      statuses,
    });
    expect(result.status.requiredChecksState).toBe(expected);
  });

  it.each([
    ['forbidden', { statuses: 403 }],
    ['incomplete', { totals: { statuses: 3 } }],
    [
      'past the page cap',
      {
        maxPages: 2,
        pageSize: 1,
        statuses: [
          status(1, 'success'),
          status(2, 'success'),
          status(3, 'success'),
        ],
      },
    ],
    [
      'malformed',
      { statuses: [{ id: 1, state: 'success', context: 'ci/build' }] },
    ],
  ] satisfies [
    string,
    Scenario,
  ][])('keeps required checks unknown when statuses are %s', async (_name, scenario) => {
    const result = await evaluate(scenario);
    expect(result.facts.requiredChecks.status).toBe('unknown');
    expect(result.status.readyToMerge).toBe(false);
  });

  it('blocks on official rejections only', async () => {
    const rejected = await evaluate({
      reviews: [
        review(1),
        review(2, { state: 'REQUEST_CHANGES', stale: true, user: { id: 12 } }),
      ],
    });
    expect(rejected.status.reviewsState).toBe('changes_requested');
    const ignored = await evaluate({
      reviews: [
        review(1),
        review(2, {
          state: 'REQUEST_CHANGES',
          official: false,
          user: { id: 12 },
        }),
        review(3, {
          state: 'REQUEST_CHANGES',
          dismissed: true,
          user: { id: 13 },
        }),
      ],
    });
    expect(ignored.status.reviewsState).toBe('approved');
  });

  it.each([
    ['unofficial', review(1, { official: false })],
    ['dismissed', review(1, { dismissed: true })],
    ['commented', review(1, { state: 'COMMENT' })],
  ])('does not count a %s review as approval', async (_name, only) => {
    const result = await evaluate({ reviews: [only] });
    expect(result.status.reviewsState).toBe('review_required');
  });

  it('counts a stale approval only when the readable rule allows it', async () => {
    const reviews = [review(1, { stale: true })];
    expect((await evaluate({ reviews })).status.reviewsState).toBe('approved');
    const ignored = await evaluate({
      reviews,
      rules: [rule({ ignore_stale_approvals: true })],
    });
    expect(ignored.status.reviewsState).toBe('review_required');
    const unreadable = await evaluate({ reviews, rules: 403 });
    expect(unreadable.status.reviewsState).toBe('review_required');
  });

  it('honours pending official review requests', async () => {
    const reviews = [
      review(1),
      review(2, { state: 'REQUEST_REVIEW', user: null, team: { id: 4 } }),
    ];
    expect((await evaluate({ reviews })).status.reviewsState).toBe('approved');
    const blocking = await evaluate({
      reviews,
      rules: [rule({ block_on_official_review_requests: true })],
    });
    expect(blocking.status.reviewsState).toBe('review_required');
    const unreadable = await evaluate({ reviews, rules: 403 });
    expect(unreadable.status.reviewsState).toBe('review_required');
  });

  it('reads past a page emptied by hidden pending reviews', async () => {
    const { provider } = forgejo({
      reviews: [review(1)],
      totals: { reviews: 2 },
    });
    const facts = await provider.getPullRequestFacts(7);
    expect(facts.reviews).toMatchObject({ status: 'known' });
  });

  it('keeps review facts unknown when reviews are unreadable', async () => {
    const result = await evaluate({ reviews: 403 });
    expect(result.facts.reviews.status).toBe('unknown');
    expect(result.facts.reviewThreads.status).toBe('unknown');
    expect(result.status.unresolvedReviewThreads).toBeNull();
    expect(result.status.readyToMerge).toBe(false);
  });

  it('groups code comments into conversations resolved by their first comment', async () => {
    const resolver = { id: 3, login: 'resolver' };
    const result = await evaluate({
      reviews: [review(1, { comments_count: 5 })],
      comments: {
        1: [
          // Resolved: only the first comment carries the resolver.
          comment(11, { resolver }),
          comment(12),
          // Unresolved even though a reply claims a resolver.
          comment(21, { position: 9 }),
          comment(22, { position: 9, resolver }),
          // Same line on the old side is another conversation.
          comment(31, { position: 0, original_position: 4 }),
        ],
      },
    });
    expect(result.facts.reviewThreads).toEqual({
      status: 'known',
      value: { total: 3, unresolved: 2, unresolvedIds: ['21', '31'] },
    });
    expect(result.status.readyToMerge).toBe(false);
  });

  it.each([
    ['forbidden', 403],
    ['truncated', [comment(11)]],
    ['malformed', [comment(11), { id: 12 }]],
  ])('keeps threads unknown when comments are %s', async (_name, value) => {
    const result = await evaluate({
      reviews: [review(1, { comments_count: 2 })],
      comments: { 1: value },
    });
    expect(result.facts.reviewThreads.status).toBe('unknown');
    expect(result.status.readyToMerge).toBe(false);
  });

  it('restarts once when the head moves mid-read', async () => {
    const { provider, requests } = forgejo({
      pulls: [pull(), pull({}, NEXT), pull({}, NEXT)],
    });
    const facts = await provider.getPullRequestFacts(7);
    expect(facts.pullRequest.headSha).toBe(NEXT);
    expect(requests).toContain(`/statuses/${NEXT}`);
    expect(facts.requiredChecks).toMatchObject({
      value: { headChecks: [{ headSha: NEXT }] },
    });
  });

  it('throws retryably when the head keeps moving', async () => {
    const { provider } = forgejo({
      pulls: [pull(), pull({}, NEXT), pull({}, OLD)],
    });
    await expect(provider.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      retryable: true,
    });
  });

  it.each([
    [429, 'RATE_LIMITED'],
    [401, 'AUTHENTICATION_FAILED'],
    [502, 'PROVIDER_ERROR'],
  ])('throws on upstream %i instead of reporting facts', async (code, name) => {
    for (const scenario of [
      { branch: code },
      { rules: code },
      { statuses: code },
      { dependencies: code },
    ]) {
      const { provider } = forgejo(scenario);
      await expect(provider.getPullRequestFacts(7)).rejects.toMatchObject({
        code: name,
      });
    }
  });

  it.each([
    [
      'another repository',
      pull({ base: { ref: 'release/v1', repo: { full_name: 'x/y' } } }),
    ],
    ['no base repository', pull({ base: { ref: 'release/v1' } })],
    ['no head', pull({ head: {} })],
    ['no draft flag', pull({ draft: undefined })],
    ['another number', pull({ number: 8 })],
  ])('rejects a pull request payload with %s', async (_name, value) => {
    const { provider } = forgejo({ pulls: [value] });
    await expect(provider.getPullRequestFacts(7)).rejects.toBeInstanceOf(
      ForgeError,
    );
  });
});
