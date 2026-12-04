import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitHubAppAuth } from './app.js';
import { GitHubForgeProvider } from './forge.js';
import { GitHubTransport } from './transport.js';

type Json = Record<string, unknown>;

const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);

function connection(
  nodes: unknown[],
  options: { total?: number; next?: string } = {},
): Json {
  return {
    totalCount: options.total ?? nodes.length,
    pageInfo: {
      hasNextPage: options.next !== undefined,
      endCursor: options.next ?? null,
    },
    nodes,
  };
}

function state(overrides: Json = {}): Json {
  return {
    number: 7,
    headRefOid: HEAD,
    headRefName: 'feature',
    baseRefName: 'release/1.0',
    baseRefOid: 'c'.repeat(40),
    state: 'OPEN',
    merged: false,
    isDraft: false,
    url: 'https://github.com/acme/widgets/pull/7',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    ...overrides,
  };
}

function checkRun(id: number, overrides: Json = {}): Json {
  return {
    __typename: 'CheckRun',
    id: `CR_${id}`,
    databaseId: id,
    name: 'build',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    startedAt: '2026-01-01T00:00:00Z',
    completedAt: '2026-01-01T00:01:00Z',
    detailsUrl: `https://github.com/acme/widgets/runs/${id}`,
    isRequired: false,
    checkSuite: {
      databaseId: 500,
      app: { databaseId: 15368 },
      workflowRun: { event: 'pull_request', workflow: { databaseId: 9 } },
    },
    ...overrides,
  };
}

function statusContext(id: string, overrides: Json = {}): Json {
  return {
    __typename: 'StatusContext',
    id,
    context: 'ci/legacy',
    state: 'SUCCESS',
    createdAt: '2026-01-01T00:00:00Z',
    targetUrl: 'https://ci.example/1',
    isRequired: false,
    ...overrides,
  };
}

interface Call {
  url: string;
  operation?: string;
  variables?: Json;
  signal?: AbortSignal | null;
}

interface Scenario {
  /** Pull-request state per GraphQL response; the index counts all calls. */
  state?: (operation: string, index: number) => Json;
  reviews?: (after?: string) => Json | null;
  threads?: (after?: string) => Json;
  contexts?: (after?: string) => Json | null;
  object?: unknown;
  branch?: () => Response;
  rules?: (page: number) => Response;
  graphql?: (operation: string) => Response | undefined;
}

function github(scenario: Scenario = {}) {
  const calls: Call[] = [];
  let graphqlIndex = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call: Call = { url, signal: init?.signal };
    calls.push(call);
    if (url.endsWith('/graphql')) {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Json;
      };
      const operation = /query ForgePullRequest(\w+)/.exec(body.query)?.[1];
      call.operation = operation;
      call.variables = body.variables;
      const override = scenario.graphql?.(operation ?? '');
      if (override) return override;
      const after = (body.variables.after ?? undefined) as string | undefined;
      const pullRequest: Json = {
        ...(scenario.state?.(operation ?? '', graphqlIndex++) ?? state()),
      };
      const repository: Json = { pullRequest };
      const reviews = () =>
        scenario.reviews
          ? scenario.reviews(after)
          : connection([{ id: 'R1', state: 'APPROVED' }]);
      const threads = () =>
        scenario.threads?.(after) ??
        connection([{ id: 'T1', isResolved: true }]);
      if (operation === 'Core') {
        pullRequest.latestOpinionatedReviews = reviews();
        pullRequest.reviewThreads = threads();
      } else if (operation === 'Reviews') {
        pullRequest.latestOpinionatedReviews = reviews();
      } else if (operation === 'Threads') {
        pullRequest.reviewThreads = threads();
      } else {
        const first = scenario.threads?.(undefined);
        pullRequest.reviewThreads = { totalCount: first?.totalCount ?? 1 };
        const contexts = scenario.contexts
          ? scenario.contexts(after)
          : connection([checkRun(1)]);
        repository.object =
          scenario.object !== undefined
            ? scenario.object
            : {
                __typename: 'Commit',
                oid: body.variables.oid,
                statusCheckRollup: contexts && { contexts },
              };
      }
      return Response.json({ data: { repository } });
    }
    if (url.includes('/rules/branches/')) {
      const page = Number(new URL(url).searchParams.get('page'));
      return scenario.rules?.(page) ?? Response.json([]);
    }
    if (url.includes('/branches/')) {
      return scenario.branch?.() ?? branch();
    }
    throw new Error(`Unexpected ${url}`);
  };
  const forge = new GitHubForgeProvider({
    owner: 'acme',
    repo: 'widgets',
    transport: new GitHubTransport({ token: 'token', fetch }),
  });
  return { forge, calls, fetch };
}

function branch(overrides: Json = {}): Response {
  return Response.json({
    name: 'release/1.0',
    protected: true,
    protection: {
      enabled: true,
      required_status_checks: {
        enforcement_level: 'everyone',
        contexts: ['build'],
        checks: [{ context: 'build', app_id: 15368 }],
      },
    },
    ...overrides,
  });
}

function failure(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json({ message }, { status, headers });
}

describe('GitHub pull-request readiness facts', () => {
  it('reads known facts scoped to the exact head', async () => {
    const { forge, calls } = github({
      contexts: () => connection([checkRun(1), statusContext('SC_1')]),
    });
    const signal = new AbortController().signal;

    const facts = await forge.getPullRequestFacts(7, { signal });

    expect(forge.provider).toBe('github');
    expect(forge.repository).toBe('acme/widgets');
    expect(forge.capabilities.review_threads).toBe('supported');
    expect(facts).toMatchObject({
      provider: 'github',
      repository: 'acme/widgets',
      pullRequest: {
        number: 7,
        state: 'open',
        merged: false,
        draft: false,
        headSha: HEAD,
        headRef: 'feature',
        baseRef: 'release/1.0',
      },
      mergeability: {
        status: 'known',
        value: { mergeable: 'mergeable', mergeStateStatus: 'clean' },
      },
      reviewThreads: {
        status: 'known',
        value: { total: 1, unresolved: 0, unresolvedIds: [] },
      },
      reviews: {
        status: 'known',
        value: { state: 'approved', approvals: 1, changesRequested: 0 },
      },
    });
    expect(facts.requiredChecks).toEqual({
      status: 'known',
      value: {
        required: [{ context: 'build', appId: '15368' }],
        headChecks: [
          expect.objectContaining({
            id: '1',
            source: 'check_run',
            name: 'build',
            headSha: HEAD,
            state: 'success',
            appId: '15368',
            supersedeKey: '9:pull_request',
          }),
          expect.objectContaining({
            id: 'SC_1',
            source: 'status',
            name: 'ci/legacy',
            state: 'success',
          }),
        ],
      },
    });
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.github.com/graphql',
      'https://api.github.com/repos/acme/widgets/branches/release%2F1.0',
      'https://api.github.com/repos/acme/widgets/rules/branches/release%2F1.0?per_page=100&page=1',
      'https://api.github.com/graphql',
    ]);
    expect(calls.every((call) => call.signal === signal)).toBe(true);
    expect(calls[3].variables).toMatchObject({ oid: HEAD, number: 7 });
  });

  it('reports a merged pull request as closed and merged', async () => {
    const { forge } = github({
      state: () => state({ state: 'MERGED', merged: true }),
    });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.pullRequest).toMatchObject({ state: 'closed', merged: true });
  });

  it('paginates reviews, threads, and head checks completely', async () => {
    const { forge, calls } = github({
      reviews: (after) =>
        after
          ? connection([{ id: 'R2', state: 'CHANGES_REQUESTED' }], { total: 2 })
          : connection([{ id: 'R1', state: 'APPROVED' }], {
              total: 2,
              next: 'r1',
            }),
      threads: (after) =>
        after
          ? connection([{ id: 'T2', isResolved: false }], { total: 2 })
          : connection([{ id: 'T1', isResolved: true }], {
              total: 2,
              next: 't1',
            }),
      contexts: (after) =>
        after
          ? connection([statusContext('SC_1', { state: 'FAILURE' })], {
              total: 2,
            })
          : connection([checkRun(1)], { total: 2, next: 'c1' }),
    });

    const facts = await forge.getPullRequestFacts(7);

    expect(facts.reviews).toMatchObject({
      value: { approvals: 1, changesRequested: 1 },
    });
    expect(facts.reviewThreads).toMatchObject({
      value: { total: 2, unresolved: 1, unresolvedIds: ['T2'] },
    });
    expect(facts.requiredChecks).toMatchObject({
      value: { headChecks: [{ state: 'success' }, { state: 'failure' }] },
    });
    expect(calls.flatMap((call) => call.operation ?? [])).toEqual([
      'Core',
      'Reviews',
      'Threads',
      'Checks',
      'Checks',
    ]);
  });

  it('unions classic protection, rulesets, and rollup requirements', async () => {
    const filler = Array.from({ length: 99 }, () => ({ type: 'deletion' }));
    const { forge } = github({
      branch: () =>
        branch({
          protection: {
            enabled: true,
            required_status_checks: {
              contexts: ['build', 'legacy-only', 'any-app'],
              checks: [
                { context: 'build', app_id: 15368 },
                { context: 'any-app', app_id: -1 },
              ],
            },
          },
        }),
      rules: (page) =>
        Response.json(
          page === 1
            ? [
                {
                  type: 'required_status_checks',
                  parameters: {
                    required_status_checks: [
                      { context: 'build', integration_id: 15368 },
                      { context: 'lint' },
                    ],
                  },
                },
                ...filler,
              ]
            : [
                {
                  type: 'pull_request',
                  parameters: { required_approving_review_count: 2 },
                },
              ],
        ),
      contexts: () =>
        connection([
          checkRun(1, { isRequired: true }),
          statusContext('SC_1', { context: 'surprise', isRequired: true }),
          statusContext('SC_2', { context: 'optional' }),
        ]),
    });

    const facts = await forge.getPullRequestFacts(7);

    expect(facts.requiredChecks).toMatchObject({
      status: 'known',
      value: {
        required: [
          { context: 'build', appId: '15368' },
          { context: 'any-app' },
          { context: 'legacy-only' },
          { context: 'lint' },
          { context: 'surprise' },
        ],
      },
    });
    expect(facts.reviews).toMatchObject({ value: { requiredApprovals: 2 } });
  });

  it.each([
    ['unprotected branch', { protected: false, protection: undefined }],
    [
      'ruleset-only protection',
      {
        protection: {
          enabled: false,
          required_status_checks: {
            enforcement_level: 'off',
            contexts: [],
            checks: [],
          },
        },
      },
    ],
  ])('knows there are no classic requirements for an %s', async (_, body) => {
    const { forge } = github({ branch: () => branch(body) });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.requiredChecks).toMatchObject({
      status: 'known',
      value: { required: [] },
    });
  });

  it.each<[string, Scenario]>([
    ['branch 403', { branch: () => failure(403, 'Resource not accessible') }],
    ['branch 404', { branch: () => failure(404, 'Branch not found') }],
    ['rules 403', { rules: () => failure(403, 'Upgrade to GitHub Pro') }],
    ['rules 404', { rules: () => failure(404, 'Not Found') }],
    [
      'protected branch without protection',
      { branch: () => branch({ protection: undefined }) },
    ],
    [
      'enabled protection without status checks',
      { branch: () => branch({ protection: { enabled: true } }) },
    ],
    [
      'empty status check summary',
      {
        branch: () =>
          branch({
            protection: { enabled: true, required_status_checks: {} },
          }),
      },
    ],
    ['redirected branch', { branch: () => branch({ name: 'main' }) }],
    ['non-array rules', { rules: () => Response.json({}) }],
    [
      'malformed required check rule',
      {
        rules: () =>
          Response.json([{ type: 'required_status_checks', parameters: {} }]),
      },
    ],
    [
      'required workflows rule',
      { rules: () => Response.json([{ type: 'workflows', parameters: {} }]) },
    ],
    [
      'endless rules',
      {
        rules: () =>
          Response.json(
            Array.from({ length: 100 }, () => ({ type: 'deletion' })),
          ),
      },
    ],
  ])('never knows required checks after %s', async (_, scenario) => {
    const { forge } = github({
      ...scenario,
      contexts: () => connection([checkRun(1, { isRequired: true })]),
    });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.requiredChecks.status).toBe('unknown');
  });

  it.each<[string, Scenario]>([
    ['null commit', { object: null }],
    ['non-commit object', { object: { __typename: 'Tree' } }],
    [
      'different commit',
      {
        object: {
          __typename: 'Commit',
          oid: NEXT_HEAD,
          statusCheckRollup: null,
        },
      },
    ],
    ['short count', { contexts: () => connection([], { total: 3 }) }],
    ['null node', { contexts: () => connection([null]) }],
    [
      'stuck cursor',
      { contexts: () => connection([checkRun(1)], { next: 'same' }) },
    ],
    [
      'rollup vanishing between pages',
      {
        contexts: (after) =>
          after ? null : connection([checkRun(1)], { next: 'c1' }),
      },
    ],
    [
      'unknown context type',
      { contexts: () => connection([{ __typename: 'Other', id: 'x' }]) },
    ],
    [
      'missing isRequired',
      { contexts: () => connection([checkRun(1, { isRequired: null })]) },
    ],
  ])('never knows required checks with a %s', async (_, scenario) => {
    const { forge } = github(scenario);
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.requiredChecks.status).toBe('unknown');
  });

  it('stops at the page cap instead of truncating', async () => {
    let page = 0;
    const { forge, calls } = github({
      contexts: () => {
        page += 1;
        return connection([checkRun(page)], { next: `c${page}` });
      },
    });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.requiredChecks).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('page limit'),
    });
    expect(calls.filter((call) => call.operation === 'Checks')).toHaveLength(
      30,
    );
  });

  it('treats a commit without a rollup as having no checks', async () => {
    const { forge } = github({ contexts: () => null });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.requiredChecks).toMatchObject({
      status: 'known',
      value: { headChecks: [] },
    });
  });

  it.each<[string, Scenario]>([
    ['short count', { threads: () => connection([], { total: 1 }) }],
    ['missing resolution', { threads: () => connection([{ id: 'T1' }]) }],
    [
      'repeated node across pages',
      {
        threads: (after) =>
          connection([{ id: 'T1', isResolved: true }], {
            total: 2,
            next: after ? undefined : 't1',
          }),
      },
    ],
  ])('never knows review threads with a %s', async (_, scenario) => {
    const { forge } = github(scenario);
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.reviewThreads.status).toBe('unknown');
  });

  it('maps check states without treating unfinished runs as passing', async () => {
    const cases: [Json, string][] = [
      [{ conclusion: 'NEUTRAL' }, 'success'],
      [{ conclusion: 'SKIPPED' }, 'success'],
      [{ conclusion: 'CANCELLED' }, 'failure'],
      [{ conclusion: 'STALE' }, 'failure'],
      [{ conclusion: 'ACTION_REQUIRED' }, 'failure'],
      [{ conclusion: null }, 'pending'],
      [{ conclusion: 'SOMETHING_NEW' }, 'pending'],
      [{ status: 'IN_PROGRESS', conclusion: 'SUCCESS' }, 'pending'],
    ];
    const statuses: [string, string][] = [
      ['ERROR', 'failure'],
      ['PENDING', 'pending'],
      ['EXPECTED', 'pending'],
      ['SOMETHING_NEW', 'pending'],
    ];
    const { forge } = github({
      contexts: () =>
        connection([
          ...cases.map(([overrides], index) => checkRun(index + 1, overrides)),
          ...statuses.map(([value], index) =>
            statusContext(`SC_${index}`, { state: value }),
          ),
        ]),
    });
    const facts = await forge.getPullRequestFacts(7);
    if (facts.requiredChecks.status !== 'known') throw new Error('unknown');
    expect(
      facts.requiredChecks.value.headChecks.map((check) => check.state),
    ).toEqual([...cases, ...statuses].map(([, expected]) => expected));
  });

  it('keys supersession by workflow and event only', async () => {
    const external = {
      databaseId: 600,
      app: { databaseId: 99 },
      workflowRun: null,
    };
    const rerun = {
      databaseId: 501,
      app: { databaseId: 15368 },
      workflowRun: { event: 'pull_request', workflow: { databaseId: 9 } },
    };
    const { forge } = github({
      contexts: () =>
        connection([
          // Two distinct jobs sharing a name inside one workflow suite.
          checkRun(2, { conclusion: 'SUCCESS' }),
          checkRun(1, { conclusion: 'FAILURE' }),
          checkRun(3, { checkSuite: rerun }),
          checkRun(4, { checkSuite: external }),
        ]),
    });
    const facts = await forge.getPullRequestFacts(7);
    if (facts.requiredChecks.status !== 'known') throw new Error('unknown');
    expect(
      facts.requiredChecks.value.headChecks.map((check) => [
        check.id,
        check.supersedeKey,
      ]),
    ).toEqual([
      ['2', '9:pull_request#2'],
      ['1', '9:pull_request'],
      ['3', '9:pull_request'],
      ['4', undefined],
    ]);
  });

  it.each<[string | null, string[], number, string]>([
    ['APPROVED', [], 0, 'approved'],
    ['CHANGES_REQUESTED', [], 0, 'changes_requested'],
    ['REVIEW_REQUIRED', ['APPROVED'], 0, 'review_required'],
    [null, [], 0, 'not_required'],
    [null, ['CHANGES_REQUESTED'], 0, 'changes_requested'],
    [null, ['APPROVED'], 2, 'review_required'],
    [null, ['APPROVED', 'APPROVED'], 2, 'not_required'],
  ])('maps review decision %s with reviews %j requiring %i', async (reviewDecision, states, count, expected) => {
    const { forge } = github({
      state: () => state({ reviewDecision }),
      reviews: () =>
        connection(states.map((value, i) => ({ id: `R${i}`, state: value }))),
      rules: () =>
        Response.json([
          {
            type: 'pull_request',
            parameters: { required_approving_review_count: count },
          },
        ]),
    });
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.reviews).toMatchObject({
      status: 'known',
      value: { state: expected },
    });
  });

  it.each<[string, Scenario]>([
    ['decision', { state: () => state({ reviewDecision: 'NEW_DECISION' }) }],
    [
      'review state',
      { reviews: () => connection([{ id: 'R1', state: 'NEW_STATE' }]) },
    ],
    ['review connection', { reviews: () => null }],
    [
      'unreadable requirement without a decision',
      {
        state: () => state({ reviewDecision: null }),
        rules: () => failure(403, 'Resource not accessible'),
      },
    ],
  ])('never knows reviews with an unrecognized %s', async (_, scenario) => {
    const { forge } = github(scenario);
    const facts = await forge.getPullRequestFacts(7);
    expect(facts.reviews.status).toBe('unknown');
  });

  it('maps unrecognized mergeability to unknown and flags behind', async () => {
    const unrecognized = await github({
      state: () => state({ mergeable: 'NEW', mergeStateStatus: 'toString' }),
    }).forge.getPullRequestFacts(7);
    expect(unrecognized.mergeability).toEqual({
      status: 'known',
      value: { mergeable: 'unknown', mergeStateStatus: 'unknown' },
    });
    const behind = await github({
      state: () => state({ mergeStateStatus: 'BEHIND' }),
    }).forge.getPullRequestFacts(7);
    expect(behind.mergeability).toMatchObject({
      value: { mergeStateStatus: 'behind', behind: true },
    });
  });

  it('restarts once when the head changes mid-read', async () => {
    const { forge, calls } = github({
      state: (_, index) =>
        state({ headRefOid: index === 0 ? HEAD : NEXT_HEAD }),
    });

    const facts = await forge.getPullRequestFacts(7);

    expect(facts.pullRequest.headSha).toBe(NEXT_HEAD);
    expect(calls.flatMap((call) => call.operation ?? [])).toEqual([
      'Core',
      'Checks',
      'Core',
      'Checks',
    ]);
    expect(calls.at(-1)?.variables).toMatchObject({ oid: NEXT_HEAD });
  });

  it.each<[string, (index: number) => Json]>([
    ['head', (index) => ({ headRefOid: String(index).repeat(40) })],
    ['base', (index) => ({ baseRefName: index % 2 ? 'main' : 'release/1.0' })],
    [
      'decision',
      (index) => ({ reviewDecision: index % 2 ? null : 'APPROVED' }),
    ],
  ])('fails retryably while the %s keeps changing', async (_, change) => {
    const { forge } = github({ state: (__, index) => state(change(index)) });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      retryable: true,
    });
  });

  it('detects a head change between thread pages', async () => {
    const { forge } = github({
      state: (operation) =>
        state({ headRefOid: operation === 'Threads' ? NEXT_HEAD : HEAD }),
      threads: (after) =>
        after
          ? connection([{ id: 'T2', isResolved: true }], { total: 2 })
          : connection([{ id: 'T1', isResolved: true }], {
              total: 2,
              next: 't1',
            }),
    });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      retryable: true,
    });
  });

  it('restarts when a review thread appears mid-read', async () => {
    let cores = 0;
    const fake = github({
      threads: () => {
        cores += 1;
        // First read: one thread listed, two counted by verification.
        if (cores === 1) return connection([{ id: 'T1', isResolved: true }]);
        return connection([
          { id: 'T1', isResolved: true },
          { id: 'T2', isResolved: false },
        ]);
      },
    });
    const facts = await fake.forge.getPullRequestFacts(7);
    expect(facts.reviewThreads).toMatchObject({ value: { unresolved: 1 } });
    expect(fake.calls.filter((call) => call.operation === 'Core')).toHaveLength(
      2,
    );
  });

  it.each<[string, () => Response]>([
    [
      'GraphQL rate limit',
      () =>
        Response.json(
          { errors: [{ type: 'RATE_LIMITED', message: 'limit' }] },
          {
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '1800000000',
              'x-github-request-id': 'REQ',
            },
          },
        ),
    ],
    [
      'bare secondary limit',
      () => failure(403, 'You have exceeded a secondary rate limit.'),
    ],
    ['429', () => failure(429, 'slow down', { 'retry-after': '30' })],
  ])('throws RATE_LIMITED on a %s', async (name, response) => {
    const { forge } = github({ graphql: response });
    const error = await forge.getPullRequestFacts(7).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    expect(error).toMatchObject({
      rateLimit:
        name === 'GraphQL rate limit'
          ? { resetAt: new Date(1_800_000_000_000) }
          : { retryAfterMs: name === '429' ? 30_000 : 60_000 },
    });
  });

  it.each<[string, Scenario, string]>([
    [
      'secondary limit on branch',
      {
        branch: () => failure(403, 'You have exceeded a secondary rate limit'),
      },
      'RATE_LIMITED',
    ],
    [
      'exhausted quota on rules',
      {
        rules: () =>
          failure(403, 'Forbidden', { 'x-ratelimit-remaining': '0' }),
      },
      'RATE_LIMITED',
    ],
    ['5xx on branch', { branch: () => failure(502, 'Bad') }, 'PROVIDER_ERROR'],
    [
      'authentication failure on rules',
      { rules: () => failure(401, 'Bad credentials') },
      'AUTHENTICATION_FAILED',
    ],
  ])('throws on a %s instead of reporting unknown', async (_, scenario, code) => {
    const { forge } = github(scenario);
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({ code });
  });

  it('throws on transport failures', async () => {
    const forge = new GitHubForgeProvider({
      owner: 'acme',
      repo: 'widgets',
      transport: new GitHubTransport({
        token: 'token',
        fetch: async () => {
          throw new Error('offline');
        },
      }),
    });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'TRANSPORT_ERROR',
    });
  });

  it.each([
    'Core',
    'Checks',
  ])('rejects partial %s data that carries errors', async (failing) => {
    const { forge } = github({
      graphql: (operation) =>
        operation === failing
          ? Response.json({
              data: { repository: { pullRequest: state() } },
              errors: [
                { type: 'FORBIDDEN', message: 'Resource not accessible' },
              ],
            })
          : undefined,
    });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      retryable: false,
    });
  });

  it.each<[string, Json]>([
    [
      'a NOT_FOUND error',
      {
        data: { repository: { pullRequest: null } },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository', 'pullRequest'],
            message: 'Could not resolve to a PullRequest',
          },
        ],
      },
    ],
    ['a null pull request', { data: { repository: { pullRequest: null } } }],
  ])('reports a missing pull request from %s', async (_, body) => {
    const { forge } = github({ graphql: () => Response.json(body) });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it.each([
    {},
    { data: {} },
    { data: { repository: {} } },
    'html',
  ])('rejects a malformed GraphQL body %j', async (body) => {
    const { forge } = github({ graphql: () => Response.json(body) });
    await expect(forge.getPullRequestFacts(7)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });

  it('rejects invalid pull-request numbers before any request', async () => {
    const { forge, calls } = github();
    await expect(forge.getPullRequestFacts(0)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(calls).toHaveLength(0);
  });

  it('uses the GitHub Enterprise Server GraphQL endpoint', async () => {
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const fake = github();
    const urls: string[] = [];
    const auth = new GitHubAppAuth({
      appId: 1,
      privateKey,
      baseUrl: 'https://ghe.example/api/v3',
      fetch: async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith('/access_tokens')) {
          return Response.json({
            token: 'installation',
            expires_at: '2999-01-01T00:00:00Z',
          });
        }
        if (url.endsWith('/repos/acme/widgets')) return Response.json({});
        return fake.fetch(url, init);
      },
    });
    const context = await auth.createInstallationContext({
      installationId: 1,
      owner: 'acme',
      repo: 'widgets',
    });

    await context.forge.getPullRequestFacts(7);

    expect(urls).toContain('https://ghe.example/api/graphql');
    expect(urls).toContain(
      'https://ghe.example/api/v3/repos/acme/widgets/branches/release%2F1.0',
    );
  });
});
