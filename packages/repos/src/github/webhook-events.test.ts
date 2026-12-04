import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ForgeError } from '../forge/errors.js';
import type { ForgeEventEnvelope } from '../forge/types.js';
import { createGitHubWebhookFixture } from './fixtures.js';
import { GitHubWebhookVerifier, normalizeGitHubWebhook } from './webhooks.js';

const HEAD = '6dcb09b5b57875f334f61aebed695e2e4193db5e';
const BEFORE = '9049f1265b7d61be4a8904a9a27120d2064dab3b';
const BASE = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const RECEIVED = new Date('2026-07-27T03:00:00.000Z');

const repository = {
  id: 1296269,
  node_id: 'R_kgDOABPHjQ',
  name: 'widgets',
  full_name: 'acme/widgets',
  private: true,
  default_branch: 'main',
  html_url: 'https://github.com/acme/widgets',
  owner: { login: 'acme', id: 9919, type: 'Organization' },
};
const sender = { login: 'octocat', id: 583231, type: 'User' };
const installation = { id: 4242, node_id: 'MDIzOkluc3RhbGxhdGlvbjQyNDI=' };
const common = { repository, sender, installation };

const pullRequest = {
  node_id: 'PR_kwDOABPHjc5',
  number: 42,
  state: 'open',
  draft: false,
  merged: false,
  merge_commit_sha: null,
  html_url: 'https://github.com/acme/widgets/pull/42',
  updated_at: '2026-07-27T00:00:00Z',
  head: { ref: 'feature/readiness', sha: HEAD },
  base: { ref: 'main', sha: BASE },
};
const association = {
  id: 77,
  number: 42,
  head: { ref: 'feature/readiness', sha: HEAD, repo: { id: 1296269 } },
  base: { ref: 'main', sha: BASE, repo: { id: 1296269 } },
};
const correlation = {
  number: 42,
  headSha: HEAD,
  headRef: 'feature/readiness',
  baseSha: BASE,
  baseRef: 'main',
};
const comment = {
  id: 1001,
  body: 'Please adjust.',
  user: sender,
  created_at: '2026-07-27T01:00:00Z',
  updated_at: '2026-07-27T01:05:00Z',
  html_url: 'https://github.com/acme/widgets/pull/42#discussion_r1001',
};
const expectedComment = {
  id: '1001',
  body: 'Please adjust.',
  author: { id: '583231', login: 'octocat', type: 'User' },
  createdAt: new Date('2026-07-27T01:00:00Z'),
  updatedAt: new Date('2026-07-27T01:05:00Z'),
  url: comment.html_url,
};

const fixtures = {
  pull_request: {
    ...common,
    action: 'synchronize',
    number: 42,
    before: BEFORE,
    after: HEAD,
    pull_request: pullRequest,
  },
  pull_request_review: {
    ...common,
    action: 'submitted',
    pull_request: pullRequest,
    review: {
      id: 80,
      state: 'changes_requested',
      body: 'Not yet.',
      commit_id: HEAD,
      submitted_at: '2026-07-27T01:10:00Z',
      user: sender,
    },
  },
  pull_request_review_comment: {
    ...common,
    action: 'created',
    pull_request: pullRequest,
    comment: {
      ...comment,
      path: 'src/index.ts',
      commit_id: HEAD,
      original_commit_id: BEFORE,
      pull_request_review_id: 80,
      in_reply_to_id: 999,
    },
  },
  check_run: {
    ...common,
    action: 'completed',
    check_run: {
      id: 128620228,
      name: 'Required CI',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://github.com/acme/widgets/runs/128620228',
      external_id: 'job-1',
      started_at: '2026-07-27T01:00:00Z',
      completed_at: '2026-07-27T01:20:00Z',
      app: { id: 15368, name: 'GitHub Actions' },
      pull_requests: [association],
    },
  },
  check_suite: {
    ...common,
    action: 'completed',
    check_suite: {
      id: 118578147,
      head_branch: 'feature/readiness',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'failure',
      created_at: '2026-07-27T01:00:00Z',
      updated_at: '2026-07-27T01:25:00Z',
      app: { id: 15368, name: 'GitHub Actions' },
      pull_requests: [association],
    },
  },
  workflow_run: {
    ...common,
    action: 'completed',
    workflow: { id: 159038, name: 'CI' },
    workflow_run: {
      id: 30433642,
      name: 'CI',
      workflow_id: 159038,
      head_sha: HEAD,
      head_branch: 'feature/readiness',
      event: 'pull_request',
      status: 'completed',
      conclusion: 'success',
      run_number: 562,
      run_attempt: 2,
      created_at: '2026-07-27T01:00:00Z',
      updated_at: '2026-07-27T01:30:00Z',
      html_url: 'https://github.com/acme/widgets/actions/runs/30433642',
      pull_requests: [association],
    },
  },
  issue_comment: {
    ...common,
    action: 'edited',
    issue: {
      number: 42,
      pull_request: {
        url: 'https://api.github.com/repos/acme/widgets/pulls/42',
      },
      updated_at: '2026-07-27T02:00:00Z',
    },
    comment,
  },
  push: {
    ...common,
    ref: 'refs/heads/main',
    before: BEFORE,
    after: HEAD,
    forced: true,
    created: false,
    deleted: false,
    head_commit: { id: HEAD, timestamp: '2026-07-27T01:40:00Z' },
  },
  merge_group: {
    ...common,
    action: 'checks_requested',
    merge_group: {
      head_sha: HEAD,
      head_ref: `refs/heads/gh-readonly-queue/main/pr-42-${BASE}`,
      base_sha: BASE,
      base_ref: 'refs/heads/main',
      head_commit: { id: HEAD, timestamp: '2026-07-27T01:50:00Z' },
    },
  },
} as const;

const expectedPullRequest = {
  id: 'PR_kwDOABPHjc5',
  number: 42,
  state: 'open',
  draft: false,
  merged: false,
  headSha: HEAD,
  headRef: 'feature/readiness',
  baseSha: BASE,
  baseRef: 'main',
};

const expected: Record<
  keyof typeof fixtures,
  { observation: Record<string, unknown>; occurredAt: string }
> = {
  pull_request: {
    observation: {
      kind: 'pull_request',
      pullRequest: expectedPullRequest,
      headTransition: { beforeSha: BEFORE, afterSha: HEAD },
    },
    occurredAt: '2026-07-27T00:00:00Z',
  },
  pull_request_review: {
    observation: {
      kind: 'review',
      pullRequest: expectedPullRequest,
      review: {
        id: '80',
        state: 'changes_requested',
        body: 'Not yet.',
        commitSha: HEAD,
        submittedAt: new Date('2026-07-27T01:10:00Z'),
        author: { login: 'octocat' },
      },
    },
    occurredAt: '2026-07-27T01:10:00Z',
  },
  pull_request_review_comment: {
    observation: {
      kind: 'review_comment',
      pullRequest: expectedPullRequest,
      comment: {
        ...expectedComment,
        path: 'src/index.ts',
        commitSha: HEAD,
        originalCommitSha: BEFORE,
        reviewId: '80',
        inReplyToId: '999',
      },
    },
    occurredAt: '2026-07-27T01:05:00Z',
  },
  check_run: {
    observation: {
      kind: 'check',
      check: {
        id: '128620228',
        name: 'Required CI',
        headSha: HEAD,
        status: 'completed',
        conclusion: 'success',
        externalId: 'job-1',
        startedAt: new Date('2026-07-27T01:00:00Z'),
        completedAt: new Date('2026-07-27T01:20:00Z'),
      },
      pullRequests: [correlation],
    },
    occurredAt: '2026-07-27T01:20:00Z',
  },
  check_suite: {
    observation: {
      kind: 'check',
      check: {
        id: '118578147',
        name: 'GitHub Actions',
        headSha: HEAD,
        status: 'completed',
        conclusion: 'failure',
      },
      pullRequests: [correlation],
    },
    occurredAt: '2026-07-27T01:25:00Z',
  },
  workflow_run: {
    observation: {
      kind: 'workflow_run',
      workflowRun: {
        id: '30433642',
        name: 'CI',
        workflowId: '159038',
        headSha: HEAD,
        headBranch: 'feature/readiness',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
        runNumber: 562,
        runAttempt: 2,
        createdAt: new Date('2026-07-27T01:00:00Z'),
        updatedAt: new Date('2026-07-27T01:30:00Z'),
        url: 'https://github.com/acme/widgets/actions/runs/30433642',
      },
      pullRequests: [correlation],
    },
    occurredAt: '2026-07-27T01:30:00Z',
  },
  issue_comment: {
    observation: {
      kind: 'comment',
      subject: { type: 'pull_request', number: 42 },
      comment: expectedComment,
    },
    occurredAt: '2026-07-27T01:05:00Z',
  },
  push: {
    observation: {
      kind: 'push',
      ref: 'refs/heads/main',
      beforeSha: BEFORE,
      afterSha: HEAD,
      forced: true,
      created: false,
      deleted: false,
    },
    occurredAt: '2026-07-27T01:40:00Z',
  },
  merge_group: {
    observation: {
      kind: 'merge_group',
      headSha: HEAD,
      headRef: `refs/heads/gh-readonly-queue/main/pr-42-${BASE}`,
      baseSha: BASE,
      baseRef: 'refs/heads/main',
    },
    occurredAt: '2026-07-27T01:50:00Z',
  },
};

const events = Object.keys(fixtures) as (keyof typeof fixtures)[];
const verifier = new GitHubWebhookVerifier({
  secrets: 'secret',
  now: () => RECEIVED,
});

function deliver(
  event: string,
  payload: unknown,
  deliveryId = `delivery-${event}`,
): ForgeEventEnvelope {
  const fixture = createGitHubWebhookFixture({
    secret: 'secret',
    deliveryId,
    event,
    payload,
  });
  return verifier.verifyAndNormalize(fixture.rawBody, fixture.headers);
}

function observe(event: string, payload: unknown) {
  return normalizeGitHubWebhook('delivery', event, payload, RECEIVED)
    .observation;
}

/** Returns a copy of `payload` with the dotted `path` replaced. */
function mutate(payload: unknown, path: string, value: unknown): unknown {
  const copy = structuredClone(payload) as Record<string, unknown>;
  const keys = path.split('.');
  const last = keys.pop() as string;
  let target = copy;
  for (const key of keys) target = target[key] as Record<string, unknown>;
  if (value === undefined) delete target[last];
  else target[last] = value;
  return copy;
}

describe('GitHub webhook event coverage', () => {
  it.each(events)('normalizes a signed %s delivery', (event) => {
    const envelope = deliver(event, fixtures[event]);

    expect(envelope).toMatchObject({
      provider: 'github',
      deliveryId: `delivery-${event}`,
      event,
      receivedAt: RECEIVED,
      occurredAt: new Date(expected[event].occurredAt),
      installation: { id: '4242' },
      repository: { fullName: 'acme/widgets', id: 'R_kgDOABPHjQ' },
      actor: { login: 'octocat' },
    });
    expect(envelope.observation).toMatchObject(expected[event].observation);
    expect(envelope.raw).toEqual(fixtures[event]);
  });

  it.each(events)('treats a repeated %s delivery identically', (event) => {
    const first = deliver(event, fixtures[event], 'same-guid');
    expect(deliver(event, fixtures[event], 'same-guid')).toEqual(first);
    const retried = deliver(event, fixtures[event], 'new-guid');
    expect(retried).toEqual({ ...first, deliveryId: 'new-guid' });
  });

  it.each(events)('rejects unauthenticated %s deliveries', (event) => {
    const fixture = createGitHubWebhookFixture({
      secret: 'other-secret',
      deliveryId: 'forged',
      event,
      payload: fixtures[event],
    });
    expect(() =>
      verifier.verifyAndNormalize(fixture.rawBody, fixture.headers),
    ).toThrow(expect.objectContaining({ code: 'SIGNATURE_INVALID' }));
  });

  it('reports a plain issue conversation as an issue subject', () => {
    expect(
      observe(
        'issue_comment',
        mutate(fixtures.issue_comment, 'issue.pull_request', undefined),
      ),
    ).toMatchObject({
      kind: 'comment',
      subject: { type: 'issue', number: 42 },
    });
  });

  it.each([
    ['a non-synchronize action', 'action', 'edited'],
    ['a missing before SHA', 'before', undefined],
    ['a missing after SHA', 'after', undefined],
  ])('omits the head transition for %s', (_name, path, value) => {
    const observation = observe(
      'pull_request',
      mutate(fixtures.pull_request, path, value),
    );
    expect(observation.kind).toBe('pull_request');
    expect(observation).not.toHaveProperty('headTransition');
  });

  it.each([
    'check_run',
    'check_suite',
    'workflow_run',
  ] as const)('keeps only usable same-repository associations on %s', (event) => {
    const observation = observe(
      event,
      mutate(fixtures[event], `${event}.pull_requests`, [
        null,
        { number: '42' },
        { number: 0 },
        { number: 5, base: { repo: { id: 999 } } },
        association,
      ]),
    );
    expect(observation).toMatchObject({ pullRequests: [correlation] });
    expect(observation).toHaveProperty('pullRequests.length', 1);
    expect(
      observe(
        event,
        mutate(fixtures[event], `${event}.pull_requests`, undefined),
      ),
    ).toMatchObject({ pullRequests: [] });
  });

  it('keeps an unfinished check suite unfinished', () => {
    const queued = mutate(
      mutate(fixtures.check_suite, 'check_suite.status', null),
      'check_suite.conclusion',
      null,
    );
    expect(observe('check_suite', queued)).toMatchObject({
      check: { status: 'queued', conclusion: undefined },
    });
  });
});

describe('GitHub webhook malformed and unknown input', () => {
  const required: [keyof typeof fixtures, string][] = [
    ['pull_request', 'pull_request.number'],
    ['pull_request', 'pull_request.head.sha'],
    ['pull_request_review', 'pull_request.number'],
    ['pull_request_review', 'pull_request.head.sha'],
    ['pull_request_review', 'review.id'],
    ['pull_request_review_comment', 'pull_request.number'],
    ['pull_request_review_comment', 'pull_request.head.sha'],
    ['pull_request_review_comment', 'comment.id'],
    ['check_run', 'check_run.id'],
    ['check_run', 'check_run.head_sha'],
    ['check_suite', 'check_suite.id'],
    ['check_suite', 'check_suite.head_sha'],
    ['workflow_run', 'workflow_run.id'],
    ['workflow_run', 'workflow_run.head_sha'],
    ['issue_comment', 'issue.number'],
    ['issue_comment', 'comment.id'],
    ['push', 'ref'],
    ['push', 'after'],
    ['merge_group', 'merge_group.head_sha'],
  ];
  // The last value makes String()/Number() throw if it is ever coerced.
  const invalid = [undefined, null, '', -1, 1.5, { toString: 0, valueOf: 0 }];

  it.each(required)('marks %s without a usable %s malformed', (event, path) => {
    for (const value of invalid) {
      const payload = mutate(fixtures[event], path, value);
      const envelope = deliver(event, payload);
      expect(envelope.observation).toEqual({
        kind: 'unknown',
        reason: 'malformed_payload',
        detail: path,
      });
      expect(envelope.raw).toEqual(JSON.parse(JSON.stringify(payload)));
      expect(envelope.repository?.fullName).toBe('acme/widgets');
    }
  });

  it.each(['42', 0])('does not coerce pull request number %j', (number) => {
    expect(
      observe(
        'pull_request',
        mutate(fixtures.pull_request, 'pull_request.number', number),
      ),
    ).toMatchObject({ kind: 'unknown', detail: 'pull_request.number' });
  });

  it('does not report a merge without an exact head', () => {
    const closed = mutate(
      mutate(
        mutate(fixtures.pull_request, 'action', 'closed'),
        'pull_request.merged',
        true,
      ),
      'pull_request.head',
      undefined,
    );
    expect(observe('pull_request', closed).kind).toBe('unknown');
  });

  it.each([
    ['status', 'sha'],
    ['deployment', 'deployment.id'],
    ['deployment_status', 'deployment.id'],
    ['installation', 'installation.id'],
    ['installation_repositories', 'installation.id'],
    ['repository', 'repository'],
  ])('marks an empty %s payload malformed', (event, detail) => {
    expect(observe(event, {})).toEqual({
      kind: 'unknown',
      reason: 'malformed_payload',
      detail,
    });
  });

  it.each([
    null,
    7,
    'text',
    [],
    true,
  ])('never throws for a non-object payload %j', (payload) => {
    for (const event of events) {
      const envelope = deliver(event, payload);
      expect(envelope.observation).toMatchObject({
        kind: 'unknown',
        reason: 'malformed_payload',
      });
      expect(envelope.raw).toEqual(payload);
    }
  });

  it('ignores hostile optional values without throwing', () => {
    const hostile = { toString: 0, valueOf: 0 };
    const envelope = normalizeGitHubWebhook('delivery', 'workflow_run', {
      installation: { id: hostile },
      repository: { ...repository, node_id: hostile },
      sender: { login: 'octocat', id: hostile },
      workflow_run: {
        id: 1,
        head_sha: HEAD,
        name: hostile,
        run_number: hostile,
        updated_at: 'not a date',
      },
    });
    expect(envelope.installation).toBeUndefined();
    expect(envelope.occurredAt).toBeUndefined();
    expect(envelope.observation).toMatchObject({
      kind: 'workflow_run',
      workflowRun: { name: '', runNumber: undefined, updatedAt: undefined },
    });
  });

  it.each([
    'pull_request_review_thread',
    'label',
    'constructor',
  ])('marks the unsupported %s event unknown and retains raw', (event) => {
    const envelope = deliver(event, fixtures.pull_request);
    expect(envelope.observation).toEqual({
      kind: 'unknown',
      reason: 'unsupported_event',
    });
    expect(envelope.raw).toEqual(fixtures.pull_request);
  });
});

describe('GitHub webhook delivery rejection', () => {
  const fixture = createGitHubWebhookFixture({
    secret: 'secret',
    deliveryId: 'delivery',
    event: 'push',
    payload: fixtures.push,
  });
  const headers = fixture.headers as Record<string, string>;

  it.each([
    ['missing', undefined],
    ['unprefixed', headers['x-hub-signature-256'].slice('sha256='.length)],
    ['truncated', headers['x-hub-signature-256'].slice(0, -2)],
    ['SHA-1', `sha1=${'0'.repeat(40)}`],
    ['wrong', `sha256=${'0'.repeat(64)}`],
  ])('rejects a %s signature', (_name, signature) => {
    expect(() =>
      verifier.verifyAndNormalize(fixture.rawBody, {
        ...headers,
        'x-hub-signature-256': signature,
      }),
    ).toThrow(expect.objectContaining({ code: 'SIGNATURE_INVALID' }));
  });

  it('rejects a tampered body', () => {
    const tampered = Uint8Array.from(fixture.rawBody);
    tampered[tampered.length - 2] ^= 1;
    expect(() => verifier.verifyAndNormalize(tampered, headers)).toThrow(
      expect.objectContaining({ code: 'SIGNATURE_INVALID' }),
    );
  });

  it.each([
    'x-github-delivery',
    'x-github-event',
  ])('rejects a delivery without %s', (name) => {
    expect(() =>
      verifier.verifyAndNormalize(fixture.rawBody, {
        ...headers,
        [name]: undefined,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it.each([
    ['invalid JSON', new TextEncoder().encode('{"ref":')],
    ['invalid UTF-8', Uint8Array.from([0x22, 0xff, 0x22])],
  ])('rejects a signed body with %s', (_name, body) => {
    const signature = createHmac('sha256', 'secret').update(body).digest('hex');
    let failure: unknown;
    try {
      verifier.verifyAndNormalize(body, {
        ...headers,
        'x-hub-signature-256': `sha256=${signature}`,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeError);
    expect(failure).toMatchObject({ code: 'INVALID_INPUT' });
  });
});
