import { describe, expect, it } from 'vitest';
import { correlateForgeEvent } from './correlation.js';
import type {
  ForgeEventEnvelope,
  ForgeObservation,
  ForgePullRequestRef,
} from './types.js';

const SHA = 'A'.repeat(40);
const SHA2 = 'b'.repeat(40);
const ZERO = '0'.repeat(40);

const pr: ForgePullRequestRef = {
  number: 5,
  state: 'open',
  headSha: SHA,
  headRef: 'feature',
  baseRef: 'main',
};

function envelope(
  observation: ForgeObservation,
  overrides: Partial<ForgeEventEnvelope> = {},
): ForgeEventEnvelope {
  return {
    provider: 'github',
    deliveryId: 'd1',
    event: 'x',
    receivedAt: new Date(),
    repository: { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' },
    installation: { id: '9' },
    observation,
    raw: {},
    ...overrides,
  };
}

describe('correlateForgeEvent', () => {
  it('ties pull-request deliveries to number, head, and head ref', () => {
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'pull_request',
          pullRequest: pr,
          headTransition: { beforeSha: SHA2, afterSha: SHA },
        }),
      ),
    ).toEqual({
      provider: 'github',
      repository: 'acme/widgets',
      scope: 'pull_request',
      pullRequestNumbers: [5],
      headShas: ['a'.repeat(40), SHA2],
      refs: ['feature'],
      headTransition: { beforeSha: SHA2, afterSha: 'a'.repeat(40) },
    });
  });

  it('includes the base ref for merges', () => {
    const c = correlateForgeEvent(envelope({ kind: 'merge', pullRequest: pr }));
    expect(c.refs).toEqual(['feature', 'main']);
  });

  it('handles reviews and review comments', () => {
    for (const observation of [
      {
        kind: 'review',
        pullRequest: pr,
        review: { id: '1', state: 'approved', commitSha: SHA2 },
      },
      {
        kind: 'review_comment',
        pullRequest: pr,
        comment: { id: '1' },
      },
    ] as ForgeObservation[]) {
      const c = correlateForgeEvent(envelope(observation));
      expect(c.scope).toBe('pull_request');
      expect(c.pullRequestNumbers).toEqual([5]);
    }
  });

  it('only correlates comments on pull requests', () => {
    const comment = { id: '1' };
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'comment',
          subject: { type: 'pull_request', number: 5 },
          comment,
        }),
      ),
    ).toMatchObject({ scope: 'pull_request', pullRequestNumbers: [5] });
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'comment',
          subject: { type: 'issue', number: 5 },
          comment,
        }),
      ).scope,
    ).toBe('none');
  });

  it('correlates checks and workflow runs to pull requests and revision', () => {
    const c = correlateForgeEvent(
      envelope({
        kind: 'check',
        check: { id: '1', name: 'ci', headSha: SHA, status: 'completed' },
        pullRequests: [{ number: 5, headRef: 'feature' }],
      }),
    );
    expect(c).toMatchObject({
      scope: 'pull_request',
      pullRequestNumbers: [5],
      headShas: ['a'.repeat(40)],
      refs: ['feature'],
    });
    const fork = correlateForgeEvent(
      envelope({
        kind: 'workflow_run',
        workflowRun: {
          id: '1',
          name: 'ci',
          headSha: SHA,
          headBranch: 'feature',
          status: 'completed',
        },
        pullRequests: [],
      }),
    );
    expect(fork).toMatchObject({
      scope: 'revision',
      headShas: ['a'.repeat(40)],
      refs: ['feature'],
    });
  });

  it('correlates statuses to their revision', () => {
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'status',
          status: { id: '1', sha: SHA, state: 'success', context: 'ci' },
        }),
      ),
    ).toMatchObject({ scope: 'revision', headShas: ['a'.repeat(40)] });
  });

  it('correlates branch pushes and ignores tags', () => {
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'push',
          ref: 'refs/heads/main',
          beforeSha: ZERO,
          afterSha: SHA2,
        }),
      ),
    ).toMatchObject({ scope: 'revision', refs: ['main'], headShas: [SHA2] });
    expect(
      correlateForgeEvent(
        envelope({ kind: 'push', ref: 'refs/tags/v1', afterSha: SHA2 }),
      ).scope,
    ).toBe('none');
    expect(
      correlateForgeEvent(
        envelope({ kind: 'push', ref: 'refs/meta/config', afterSha: SHA2 }),
      ).scope,
    ).toBe('repository');
  });

  it('parses GitHub merge-queue refs', () => {
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'merge_group',
          headSha: SHA2,
          headRef: `refs/heads/gh-readonly-queue/release/1.x/pr-42-${SHA2}`,
          baseRef: 'refs/heads/release/1.x',
        }),
      ),
    ).toMatchObject({
      scope: 'pull_request',
      pullRequestNumbers: [42],
      headShas: [SHA2],
      refs: ['release/1.x'],
    });
  });

  it('maps lifecycle, availability, and deployment events', () => {
    expect(
      correlateForgeEvent(
        envelope({
          kind: 'repository',
          repository: {
            owner: 'acme',
            name: 'widgets',
            fullName: 'acme/widgets',
          },
        }),
      ).scope,
    ).toBe('repository');
    expect(
      correlateForgeEvent(
        envelope({ kind: 'installation', installation: { id: '9' } }),
      ).scope,
    ).toBe('installation');
    expect(
      correlateForgeEvent(envelope({ kind: 'availability', available: false }))
        .scope,
    ).toBe('none');
    expect(
      correlateForgeEvent(
        envelope({ kind: 'deployment', deployment: { id: '1', sha: SHA } }),
      ),
    ).toMatchObject({ scope: 'revision', headShas: ['a'.repeat(40)] });
  });

  it('widens unknown and malformed deliveries', () => {
    expect(correlateForgeEvent(envelope({ kind: 'unknown' })).scope).toBe(
      'repository',
    );
    expect(
      correlateForgeEvent(
        envelope({ kind: 'unknown' }, { repository: undefined }),
      ).scope,
    ).toBe('installation');
    expect(
      correlateForgeEvent(
        envelope(
          { kind: 'unknown' },
          { repository: undefined, installation: undefined },
        ),
      ).scope,
    ).toBe('none');
    expect(
      correlateForgeEvent(
        envelope({ kind: 'pull_request', pullRequest: { ...pr, number: 0 } }),
      ),
    ).toMatchObject({ scope: 'repository', pullRequestNumbers: [] });
    expect(
      correlateForgeEvent(
        envelope(
          { kind: 'pull_request', pullRequest: pr },
          { repository: undefined },
        ),
      ).scope,
    ).toBe('provider');
  });
});
