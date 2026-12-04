import { describe, expect, it } from 'vitest';
import {
  createForgejoWebhookFixture,
  createGitHubWebhookFixture,
  ForgejoWebhookVerifier,
  ForgeReadinessCoordinator,
  GitHubWebhookVerifier,
} from '../index.js';
import type {
  ForgePullRequestFacts,
  ForgeReadinessSource,
} from './readiness-types.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const SECRET = 'secret';

function source(provider: 'forgejo' | 'github') {
  const state = { head: HEAD, calls: 0 };
  const reader: ForgeReadinessSource = {
    provider,
    repository: 'acme/widgets',
    async getPullRequestFacts(number): Promise<ForgePullRequestFacts> {
      state.calls += 1;
      return {
        provider,
        repository: 'acme/widgets',
        pullRequest: {
          number,
          state: 'open',
          merged: false,
          draft: false,
          headSha: state.head,
          headRef: 'feature',
          baseRef: 'main',
          baseSha: BASE,
        },
        mergeability: { status: 'known', value: { mergeable: 'mergeable' } },
        requiredChecks: {
          status: 'known',
          value: { required: [], headChecks: [] },
        },
        reviewThreads: {
          status: 'known',
          value: { total: 0, unresolved: 0, unresolvedIds: [] },
        },
        reviews: {
          status: 'known',
          value: { state: 'not_required', approvals: 0, changesRequested: 0 },
        },
      };
    },
  };
  return { reader, state };
}

const repository = {
  name: 'widgets',
  full_name: 'acme/widgets',
  owner: { login: 'acme' },
};
const pullRequest = {
  number: 42,
  state: 'open',
  head: { sha: HEAD, ref: 'feature' },
  base: { sha: BASE, ref: 'main' },
};
const association = { ...pullRequest, base: { sha: BASE, ref: 'main' } };

const githubEvents: Array<[string, Record<string, unknown>]> = [
  ['pull_request', { action: 'edited', pull_request: pullRequest }],
  [
    'pull_request_review',
    {
      action: 'submitted',
      pull_request: pullRequest,
      review: { id: 1, state: 'approved' },
    },
  ],
  [
    'pull_request_review_comment',
    { action: 'created', pull_request: pullRequest, comment: { id: 2 } },
  ],
  [
    'check_run',
    {
      action: 'completed',
      check_run: {
        id: 3,
        name: 'build',
        head_sha: HEAD,
        status: 'completed',
        pull_requests: [association],
      },
    },
  ],
  [
    'check_suite',
    {
      action: 'completed',
      // Fork deliveries omit associations; the head SHA must still correlate.
      check_suite: {
        id: 4,
        head_sha: HEAD,
        status: 'completed',
        pull_requests: [],
      },
    },
  ],
  [
    'workflow_run',
    {
      action: 'completed',
      workflow_run: {
        id: 5,
        name: 'CI',
        head_sha: HEAD,
        status: 'completed',
        pull_requests: [],
      },
    },
  ],
  [
    'issue_comment',
    {
      action: 'created',
      issue: { number: 42, pull_request: {} },
      comment: { id: 6 },
    },
  ],
  // A push to the base branch can change mergeability of open pull requests.
  ['push', { ref: 'refs/heads/main', before: BASE, after: OTHER }],
  [
    'merge_group',
    {
      action: 'checks_requested',
      merge_group: {
        head_sha: OTHER,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-42-${BASE}`,
        base_ref: 'refs/heads/main',
        base_sha: BASE,
      },
    },
  ],
];

describe('signed delivery to readiness refresh', () => {
  it.each(
    githubEvents,
  )('GitHub %s invalidates the cached read exactly once', async (event, payload) => {
    const coordinator = new ForgeReadinessCoordinator();
    const { reader, state } = source('github');
    const read = () =>
      coordinator.getPullRequestStatus({
        authorizationScope: 'installation:1',
        source: reader,
        input: {
          forgeProvider: 'github',
          repository: 'acme/widgets',
          prNumber: 42,
        },
      });
    expect((await read()).readyToMerge).toBe(true);
    await read();
    expect(state.calls).toBe(1);

    const fixture = createGitHubWebhookFixture({
      secret: SECRET,
      deliveryId: `delivery-${event}`,
      event,
      payload: { ...payload, repository },
    });
    const envelope = new GitHubWebhookVerifier({
      secrets: SECRET,
    }).verifyAndNormalize(fixture.rawBody, fixture.headers);
    expect(envelope.observation.kind).not.toBe('unknown');

    expect(coordinator.observe(envelope).affected).toHaveLength(1);
    await read();
    expect(coordinator.observe(envelope).duplicate).toBe(true);
    await read();
    expect(state.calls).toBe(2);
  });

  it('Forgejo A->B->A reversed sync deliveries defer to the provider', async () => {
    const coordinator = new ForgeReadinessCoordinator();
    const { reader, state } = source('forgejo');
    const read = (headSha?: string) =>
      coordinator.getPullRequestStatus({
        authorizationScope: 'token:1',
        source: reader,
        input: {
          forgeProvider: 'forgejo',
          repository: 'acme/widgets',
          prNumber: 42,
          headSha,
        },
      });
    await read(HEAD);

    const verifier = new ForgejoWebhookVerifier({ secrets: SECRET });
    // Newest transition (back to A) arrives first, then the stale one to B.
    for (const [deliveryId, sha] of [
      ['back-to-a', HEAD],
      ['to-b', OTHER],
    ] as const) {
      const fixture = createForgejoWebhookFixture({
        secret: SECRET,
        deliveryId,
        event: 'pull_request',
        eventType: 'pull_request_sync',
        payload: {
          action: 'synchronized',
          number: 42,
          pull_request: { ...pullRequest, head: { sha, ref: 'feature' } },
          repository,
        },
      });
      coordinator.observe(
        verifier.verifyAndNormalize(fixture.rawBody, fixture.headers),
      );
    }

    const after = await read(HEAD);
    expect(state.calls).toBe(2);
    expect(after.headSha).toBe(HEAD);
    expect(after.readyToMerge).toBe(true);
    // Same head as before, but evidence from the first A must not carry over.
    expect(after.revision?.headContinuity).toBe('possibly_changed');
    expect((await read(OTHER)).blockerReason).toMatch(/^head_mismatch:/);
  });
});
