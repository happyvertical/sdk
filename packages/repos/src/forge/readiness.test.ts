import { describe, expect, it } from 'vitest';
import {
  evaluatePullRequestReadiness,
  matchForgeCheckGlob,
  resolveRequiredChecks,
} from './readiness.js';
import type {
  ForgeHeadCheck,
  ForgePullRequestFacts,
  ForgeRequiredChecksFact,
} from './readiness-types.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function check(overrides: Partial<ForgeHeadCheck> = {}): ForgeHeadCheck {
  return {
    id: '1',
    source: 'check_run',
    name: 'ci',
    headSha: HEAD,
    state: 'success',
    ...overrides,
  };
}

function readyFacts(
  overrides: Partial<ForgePullRequestFacts> = {},
): ForgePullRequestFacts {
  return {
    provider: 'github',
    repository: 'acme/widgets',
    pullRequest: {
      number: 7,
      state: 'open',
      merged: false,
      draft: false,
      headSha: HEAD,
      headRef: 'feature',
      baseRef: 'main',
    },
    mergeability: { status: 'known', value: { mergeable: 'mergeable' } },
    requiredChecks: {
      status: 'known',
      value: { required: [{ context: 'ci' }], headChecks: [check()] },
    },
    reviewThreads: {
      status: 'known',
      value: { total: 1, unresolved: 0, unresolvedIds: [] },
    },
    reviews: {
      status: 'known',
      value: { state: 'approved', approvals: 1, changesRequested: 0 },
    },
    ...overrides,
  };
}

function checksFact(value: ForgeRequiredChecksFact) {
  return { status: 'known' as const, value };
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let s = seed;
  for (let i = copy.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

describe('matchForgeCheckGlob', () => {
  it('matches * across any characters and ? as one character', () => {
    expect(matchForgeCheckGlob('ci/*', 'ci/build/linux')).toBe(true);
    expect(matchForgeCheckGlob('ci/?', 'ci/a')).toBe(true);
    expect(matchForgeCheckGlob('ci/?', 'ci/ab')).toBe(false);
    expect(matchForgeCheckGlob('*test*', 'unit-test-run')).toBe(true);
    expect(matchForgeCheckGlob('build', 'build-2')).toBe(false);
    expect(matchForgeCheckGlob('*', '')).toBe(true);
  });

  it('stays fast on adversarial patterns', () => {
    const started = performance.now();
    expect(matchForgeCheckGlob(`${'*a'.repeat(200)}b`, 'a'.repeat(5_000))).toBe(
      false,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('resolveRequiredChecks', () => {
  it('ignores runs on other heads', () => {
    const result = resolveRequiredChecks(
      checksFact({
        required: [{ context: 'ci' }],
        headChecks: [check({ headSha: OTHER })],
      }),
      HEAD,
    );
    expect(result.state).toBe('pending');
    expect(result.checks[0]?.state).toBe('missing');
  });

  it('keeps only the newest run per group, numerically', () => {
    const result = resolveRequiredChecks(
      checksFact({
        required: [{ context: 'ci' }],
        headChecks: [
          check({ id: '10', state: 'success' }),
          check({ id: '9', state: 'failure' }),
        ],
      }),
      HEAD,
    );
    expect(result.state).toBe('success');
  });

  it('a queued rerun without times supersedes an older completed run', () => {
    const result = resolveRequiredChecks(
      checksFact({
        required: [{ context: 'ci' }],
        headChecks: [
          check({
            id: 'node-a',
            source: 'status',
            state: 'success',
            startedAt: new Date('2026-01-01T00:00:00Z'),
            completedAt: new Date('2026-01-01T00:01:00Z'),
          }),
          check({ id: 'node-b', source: 'status', state: 'pending' }),
        ],
      }),
      HEAD,
    );
    expect(result.state).toBe('pending');
  });

  it('requires every distinct supersede group to pass', () => {
    const result = resolveRequiredChecks(
      checksFact({
        required: [{ context: 'ci' }],
        headChecks: [
          check({ id: '1', supersedeKey: 'wf:1:push', state: 'success' }),
          check({
            id: '2',
            supersedeKey: 'wf:2:pull_request',
            state: 'failure',
          }),
        ],
      }),
      HEAD,
    );
    expect(result.state).toBe('failure');
  });

  it('restricts app-bound requirements to that app’s check runs', () => {
    const fact = checksFact({
      required: [{ context: 'ci', appId: '15368' }],
      headChecks: [
        check({ id: '1', appId: '999', state: 'success' }),
        check({ id: '2', source: 'status', state: 'success' }),
      ],
    });
    expect(resolveRequiredChecks(fact, HEAD).state).toBe('pending');
  });

  it('matches glob requirements and combines every match', () => {
    const fact = checksFact({
      required: [{ context: 'ci/*', match: 'glob' }],
      headChecks: [
        check({ id: '1', name: 'ci/lint', source: 'status' }),
        check({ id: '2', name: 'ci/test', source: 'status', state: 'pending' }),
      ],
    });
    expect(resolveRequiredChecks(fact, HEAD).state).toBe('pending');
  });

  it('reports none, unknown, and malformed input conservatively', () => {
    expect(
      resolveRequiredChecks(checksFact({ required: [], headChecks: [] }), HEAD)
        .state,
    ).toBe('none');
    expect(
      resolveRequiredChecks({ status: 'unsupported', reason: 'no api' }, HEAD),
    ).toMatchObject({ state: 'unknown', reason: 'unsupported: no api' });
    expect(
      resolveRequiredChecks(
        checksFact({
          required: [{ context: 'ci' }],
          headChecks: [{ ...check(), state: 'neutral' } as never],
        }),
        HEAD,
      ).state,
    ).toBe('unknown');
    expect(resolveRequiredChecks(readyFacts().requiredChecks, '').state).toBe(
      'unknown',
    );
  });

  it('is independent of input order', () => {
    const headChecks = [
      check({ id: '3', state: 'pending' }),
      check({ id: '12', state: 'success' }),
      check({ id: '4', state: 'failure' }),
      check({ id: 'x', source: 'status', state: 'failure' }),
      check({
        id: 'y',
        source: 'status',
        state: 'success',
        startedAt: new Date('2026-01-01T00:00:00Z'),
      }),
      check({ id: '1', name: 'lint', state: 'failure' }),
      check({ id: '2', name: 'lint', state: 'success' }),
      check({ id: '5', headSha: OTHER, state: 'failure' }),
    ];
    const required = [{ context: 'ci' }, { context: 'lint' }];
    const expected = resolveRequiredChecks(
      checksFact({ required, headChecks }),
      HEAD,
    );
    for (let seed = 1; seed < 40; seed++) {
      expect(
        resolveRequiredChecks(
          checksFact({
            required: shuffle(required, seed + 7),
            headChecks: shuffle(headChecks, seed),
          }),
          HEAD,
        ),
      ).toEqual(expected);
    }
    // Status 'x' (no time) is newer than 'y': failure.
    expect(expected.state).toBe('failure');
  });
});

describe('evaluatePullRequestReadiness', () => {
  it('reports ready only for complete, positive facts', () => {
    const { status, blockers } = evaluatePullRequestReadiness(readyFacts(), {
      headSha: HEAD.toUpperCase(),
    });
    expect(blockers).toEqual([]);
    expect(status).toEqual({
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      requiredChecksState: 'success',
      unresolvedReviewThreads: 0,
      reviewsState: 'approved',
      readyToMerge: true,
    });
  });

  it('carries no positive facts for a different head', () => {
    const { status, requiredChecks } = evaluatePullRequestReadiness(
      readyFacts(),
      { headSha: OTHER },
    );
    expect(status).toEqual({
      mergeable: 'unknown',
      mergeStateStatus: 'unknown',
      requiredChecksState: 'unknown',
      unresolvedReviewThreads: null,
      reviewsState: 'unknown',
      readyToMerge: false,
      blockerReason: `head_mismatch: requested head ${OTHER} but head is ${HEAD}`,
    });
    expect(requiredChecks).toEqual([]);
  });

  it.each([
    [
      'merged',
      readyFacts({
        pullRequest: {
          ...readyFacts().pullRequest,
          merged: true,
          state: 'closed',
        },
      }),
      'pull_request_merged',
      'merged',
    ],
    [
      'closed',
      readyFacts({
        pullRequest: { ...readyFacts().pullRequest, state: 'closed' },
      }),
      'pull_request_closed',
      'closed',
    ],
    [
      'draft',
      readyFacts({
        pullRequest: { ...readyFacts().pullRequest, draft: true },
      }),
      'draft',
      'draft',
    ],
    [
      'conflicting',
      readyFacts({
        mergeability: { status: 'known', value: { mergeable: 'conflicting' } },
      }),
      'conflicting',
      'dirty',
    ],
    [
      'mergeability not computed',
      readyFacts({
        mergeability: { status: 'known', value: { mergeable: 'unknown' } },
      }),
      'mergeability_unknown',
      'unknown',
    ],
    [
      'mergeability unsupported',
      readyFacts({
        mergeability: { status: 'unsupported', reason: 'not exposed' },
      }),
      'mergeability_unknown',
      'unknown',
    ],
    [
      'behind',
      readyFacts({
        mergeability: {
          status: 'known',
          value: { mergeable: 'mergeable', behind: true },
        },
      }),
      'behind',
      'behind',
    ],
    [
      'checks unknown',
      readyFacts({ requiredChecks: { status: 'unknown', reason: '403' } }),
      'required_checks_unknown',
      'blocked',
    ],
    [
      'changes requested despite approval',
      readyFacts({
        reviews: {
          status: 'known',
          value: { state: 'approved', approvals: 2, changesRequested: 1 },
        },
      }),
      'changes_requested',
      'blocked',
    ],
    [
      'approvals below requirement',
      readyFacts({
        reviews: {
          status: 'known',
          value: {
            state: 'not_required',
            approvals: 0,
            requiredApprovals: 1,
            changesRequested: 0,
          },
        },
      }),
      'review_required',
      'blocked',
    ],
    [
      'reviews unknown',
      readyFacts({ reviews: { status: 'unknown', reason: 'x' } }),
      'review_state_unknown',
      'blocked',
    ],
    [
      'threads unresolved',
      readyFacts({
        reviewThreads: {
          status: 'known',
          value: { total: 2, unresolved: 1, unresolvedIds: ['t'] },
        },
      }),
      'unresolved_review_threads',
      'blocked',
    ],
    [
      'threads unknown',
      readyFacts({ reviewThreads: { status: 'unsupported', reason: 'x' } }),
      'review_threads_unknown',
      'blocked',
    ],
    [
      'provider says blocked',
      readyFacts({
        mergeability: {
          status: 'known',
          value: { mergeable: 'mergeable', mergeStateStatus: 'blocked' },
        },
      }),
      'merge_state_blocked',
      'blocked',
    ],
    [
      'provider state unrecognized',
      readyFacts({
        mergeability: {
          status: 'known',
          value: { mergeable: 'mergeable', mergeStateStatus: 'weird' as never },
        },
      }),
      'merge_state_unknown',
      'unknown',
    ],
    [
      'missing head',
      readyFacts({
        pullRequest: { ...readyFacts().pullRequest, headSha: '' },
      }),
      'missing_head',
      'blocked',
    ],
  ])('blocks when %s', (_name, facts, code, mergeStateStatus) => {
    const { status, blockers } = evaluatePullRequestReadiness(facts);
    expect(status.readyToMerge).toBe(false);
    expect(blockers[0]?.code).toBe(code);
    expect(status.blockerReason?.startsWith(`${code}: `)).toBe(true);
    expect(status.mergeStateStatus).toBe(mergeStateStatus);
  });

  it('applies blocker precedence', () => {
    const facts = readyFacts({
      pullRequest: { ...readyFacts().pullRequest, draft: true },
      mergeability: { status: 'known', value: { mergeable: 'conflicting' } },
      reviews: { status: 'unknown', reason: 'x' },
    });
    expect(
      evaluatePullRequestReadiness(facts).blockers.map((b) => b.code),
    ).toEqual(['draft', 'conflicting', 'review_state_unknown']);
  });

  it('accepts unstable and has_hooks provider states', () => {
    for (const mergeStateStatus of ['unstable', 'has_hooks'] as const) {
      const facts = readyFacts({
        mergeability: {
          status: 'known',
          value: { mergeable: 'mergeable', mergeStateStatus },
        },
      });
      expect(evaluatePullRequestReadiness(facts).status.readyToMerge).toBe(
        true,
      );
    }
  });

  it('treats missing pull-request fields as not ready', () => {
    const facts = readyFacts({
      pullRequest: {
        ...readyFacts().pullRequest,
        draft: undefined as never,
      },
    });
    expect(evaluatePullRequestReadiness(facts).blockers[0]?.code).toBe('draft');
  });
});
