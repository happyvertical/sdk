import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ForgeSignatureError } from '../forge/errors.js';
import { createForgejoWebhookFixture } from './fixtures.js';
import { ForgejoWebhookVerifier, normalizeForgejoWebhook } from './webhooks.js';

const SECRET = 'hook-secret';
const HEAD = 'a'.repeat(40);

const repository = {
  id: 5,
  name: 'r',
  full_name: 'o/r',
  owner: { id: 1, login: 'o' },
};
const sender = { id: 2, login: 'dev' };
const pullRequest = {
  id: 900,
  number: 7,
  state: 'open',
  draft: false,
  merged: false,
  updated_at: '2026-02-01T00:00:00Z',
  head: { ref: 'feature', label: 'feature', sha: HEAD },
  base: { ref: 'main', label: 'main', sha: 'b'.repeat(40) },
};
const pullPayload = {
  action: 'synchronized',
  number: 7,
  pull_request: pullRequest,
  repository,
  sender,
  commit_id: '',
  review: null,
};

const verifier = new ForgejoWebhookVerifier({
  secrets: SECRET,
  now: () => new Date('2026-03-01T00:00:00Z'),
});

function deliver(event: string, payload: unknown, eventType?: string) {
  const fixture = createForgejoWebhookFixture({
    secret: SECRET,
    deliveryId: 'delivery-1',
    event,
    eventType,
    payload,
  });
  return verifier.verifyAndNormalize(fixture.rawBody, fixture.headers);
}

describe('ForgejoWebhookVerifier', () => {
  const fixture = createForgejoWebhookFixture({
    secret: SECRET,
    deliveryId: 'delivery-1',
    event: 'pull_request',
    eventType: 'pull_request_sync',
    payload: pullPayload,
  });
  const headers = fixture.headers as Record<string, string>;
  const identity = {
    'x-forgejo-delivery': 'delivery-1',
    'x-forgejo-event': 'pull_request',
  };

  it.each([
    ['x-forgejo-signature', headers['x-forgejo-signature']],
    ['X-Gitea-Signature', headers['x-forgejo-signature']],
    ['x-hub-signature-256', headers['x-hub-signature-256']],
  ])('accepts %s', (name, value) => {
    const envelope = verifier.verifyAndNormalize(fixture.rawBody, {
      ...identity,
      [name]: value,
    });
    expect(envelope.observation.kind).toBe('pull_request');
  });

  it('accepts Gitea-compatible identity headers and a Headers instance', () => {
    const envelope = verifier.verifyAndNormalize(
      fixture.rawBody,
      new Headers({
        'x-gitea-delivery': 'd2',
        'x-gitea-event': 'pull_request',
        'x-gitea-signature': headers['x-forgejo-signature'] as string,
      }),
    );
    expect(envelope).toMatchObject({ provider: 'forgejo', deliveryId: 'd2' });
  });

  it.each([
    ['missing', {}],
    ['empty', { 'x-forgejo-signature': '' }],
    ['wrong', { 'x-forgejo-signature': '0'.repeat(64) }],
    ['short', { 'x-forgejo-signature': 'abcd' }],
    ['sha1', { 'x-hub-signature': 'sha1=abcd' }],
  ])('rejects a %s signature', (_name, signature) => {
    expect(() =>
      verifier.verifyAndNormalize(fixture.rawBody, {
        ...identity,
        ...signature,
      }),
    ).toThrow(ForgeSignatureError);
  });

  it('rejects changed bytes before parsing them', () => {
    expect(() =>
      verifier.verifyAndNormalize(
        new TextEncoder().encode('not json'),
        fixture.headers,
      ),
    ).toThrow(ForgeSignatureError);
  });

  it('rotates secrets and rejects empty configuration', () => {
    const rotating = new ForgejoWebhookVerifier({
      secrets: ['new-secret', SECRET],
    });
    expect(
      rotating.verify(fixture.rawBody, headers['x-forgejo-signature']),
    ).toBe(1);
    expect(() => new ForgejoWebhookVerifier({ secrets: [] })).toThrow();
    expect(() => new ForgejoWebhookVerifier({ secrets: [''] })).toThrow();
  });

  it('requires identity headers and valid UTF-8 JSON', () => {
    expect(() =>
      verifier.verifyAndNormalize(fixture.rawBody, {
        'x-forgejo-signature': headers['x-forgejo-signature'],
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const raw = new Uint8Array([0xff, 0xfe]);
    const signature = createForgejoSignature(raw);
    expect(() =>
      verifier.verifyAndNormalize(raw, {
        ...identity,
        'x-forgejo-signature': signature,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('normalizes duplicates and redeliveries identically', () => {
    const first = verifier.verifyAndNormalize(fixture.rawBody, headers);
    expect(verifier.verifyAndNormalize(fixture.rawBody, headers)).toEqual(
      first,
    );
    const redelivery = verifier.verifyAndNormalize(fixture.rawBody, {
      ...headers,
      'x-forgejo-delivery': 'delivery-2',
    });
    expect(redelivery.deliveryId).toBe('delivery-2');
    expect(redelivery.observation).toEqual(first.observation);
  });
});

function createForgejoSignature(raw: Uint8Array): string {
  // The fixture signs JSON; sign arbitrary bytes the way Forgejo does.
  return createHmac('sha256', SECRET).update(raw).digest('hex');
}

describe('normalizeForgejoWebhook', () => {
  it('normalizes a pull-request synchronization without a head edge', () => {
    const envelope = deliver('pull_request', pullPayload, 'pull_request_sync');
    expect(envelope).toMatchObject({
      action: 'synchronized',
      repository: { fullName: 'o/r', id: '5' },
      actor: { login: 'dev', id: '2' },
      occurredAt: new Date('2026-02-01T00:00:00Z'),
      observation: {
        kind: 'pull_request',
        pullRequest: { number: 7, headSha: HEAD, headRef: 'feature' },
      },
      raw: pullPayload,
    });
    expect(envelope.observation).not.toHaveProperty('headTransition');
  });

  it('keeps a review request a pull-request event', () => {
    const envelope = deliver(
      'pull_request',
      { ...pullPayload, action: 'review_requested' },
      'pull_request_review_request',
    );
    expect(envelope.observation.kind).toBe('pull_request');
  });

  it('normalizes a merged close', () => {
    const envelope = deliver('pull_request', {
      ...pullPayload,
      action: 'closed',
      pull_request: {
        ...pullRequest,
        state: 'closed',
        merged: true,
        merge_commit_sha: 'm',
      },
    });
    expect(envelope.observation).toMatchObject({
      kind: 'merge',
      mergeCommitSha: 'm',
    });
  });

  it.each([
    ['pull_request_approved', 'pull_request_review_approved', 'approved'],
    [
      'pull_request_rejected',
      'pull_request_review_rejected',
      'changes_requested',
    ],
    ['pull_request_comment', 'pull_request_review_comment', 'commented'],
  ])('normalizes the %s review event', (event, type, state) => {
    const payload = {
      ...pullPayload,
      action: 'reviewed',
      review: { type, content: 'looks' },
    };
    for (const eventType of [type, undefined]) {
      expect(
        normalizeForgejoWebhook('d', event, payload, new Date(), eventType)
          .observation,
      ).toMatchObject({
        kind: 'review',
        pullRequest: { number: 7, headSha: HEAD },
        review: { id: '', state, body: 'looks', author: { login: 'dev' } },
      });
    }
  });

  it('rejects a review whose declared type contradicts the event', () => {
    const envelope = deliver('pull_request_approved', {
      ...pullPayload,
      review: { type: 'pull_request_review_rejected' },
    });
    expect(envelope.observation).toMatchObject({
      reason: 'malformed_payload',
      detail: 'review.type',
    });
  });

  it.each([
    ['pull_request_comment', true, 'pull_request'],
    ['issue_comment', false, 'issue'],
  ])('normalizes a conversation comment of type %s', (type, isPull, subject) => {
    const envelope = deliver(
      'issue_comment',
      {
        action: 'created',
        issue: { number: 7 },
        comment: { id: 33, body: 'hi', user: sender },
        is_pull: isPull,
        repository,
        sender,
      },
      type,
    );
    expect(envelope.observation).toMatchObject({
      kind: 'comment',
      subject: { type: subject, number: 7 },
      comment: { id: '33', body: 'hi', author: { login: 'dev' } },
    });
  });

  it('normalizes pushes including deletion', () => {
    const envelope = deliver('push', {
      ref: 'refs/heads/main',
      before: HEAD,
      after: '0'.repeat(40),
      repository,
      sender,
    });
    expect(envelope.observation).toMatchObject({
      kind: 'push',
      ref: 'refs/heads/main',
      beforeSha: HEAD,
      created: false,
      deleted: true,
    });
  });

  it('normalizes repository lifecycle events', () => {
    const envelope = deliver('repository', {
      action: 'deleted',
      repository,
      sender,
    });
    expect(envelope.observation).toMatchObject({
      kind: 'repository',
      repository: { fullName: 'o/r' },
    });
  });

  const run = {
    id: 44,
    workflow_id: 'ci.yml',
    title: 'commit title',
    repository,
    commit_sha: HEAD,
    prettyref: '#7',
    event: 'pull_request',
    trigger_event: 'pull_request',
    status: 'success',
    index_in_repo: 3,
    updated: '2026-02-02T00:00:00Z',
    event_payload: JSON.stringify({ pull_request: pullRequest }),
  };

  it.each([
    'workflow_run_success',
    'action_run_success',
  ])('normalizes %s with its pull request', (event) => {
    const envelope = deliver(event, { action: 'run_completed', run });
    expect(envelope.repository?.fullName).toBe('o/r');
    expect(envelope.observation).toMatchObject({
      kind: 'workflow_run',
      workflowRun: {
        id: '44',
        name: 'ci.yml',
        headSha: HEAD,
        status: 'completed',
        conclusion: 'success',
        runNumber: 3,
      },
      pullRequests: [{ number: 7, headSha: HEAD, headRef: 'feature' }],
    });
  });

  it('falls back to the pretty ref of a run', () => {
    const envelope = deliver('workflow_run_running', {
      run: { ...run, status: 'running', event_payload: '{broken' },
    });
    expect(envelope.observation).toMatchObject({
      workflowRun: { status: 'in_progress', headBranch: undefined },
      pullRequests: [{ number: 7 }],
    });
  });

  it.each([
    'status',
    'workflow_job_success',
    'pull_request_review_request',
    'create',
    'release',
    '__proto__',
  ])('reports %s as unsupported', (event) => {
    const envelope = deliver(event, {
      repository,
      sha: HEAD,
      state: 'success',
    });
    expect(envelope.observation).toEqual({
      kind: 'unknown',
      reason: 'unsupported_event',
    });
    expect(envelope.repository?.fullName).toBe('o/r');
  });

  it.each([
    ['pull_request', { ...pullPayload, repository: undefined }, 'repository'],
    ['pull_request', { ...pullPayload, number: 8 }, 'pull_request.number'],
    [
      'pull_request',
      { repository, pull_request: { ...pullRequest, number: '7' } },
      'pull_request.number',
    ],
    [
      'pull_request',
      { repository, pull_request: { ...pullRequest, head: {} } },
      'pull_request.head.sha',
    ],
    ['pull_request_approved', { ...pullPayload, review: undefined }, 'review'],
    [
      'issue_comment',
      { repository, issue: {}, comment: { id: 1 } },
      'issue.number',
    ],
    [
      'issue_comment',
      { repository, issue: { number: 1 }, comment: {} },
      'comment.id',
    ],
    ['push', { repository, after: HEAD }, 'ref'],
    ['push', { repository, ref: 'refs/heads/main' }, 'after'],
    ['repository', {}, 'repository'],
    ['workflow_run_success', { run: { ...run, id: 0 } }, 'run.id'],
    [
      'workflow_run_success',
      { run: { ...run, commit_sha: '' } },
      'run.commit_sha',
    ],
    [
      'action_run_failure',
      { run: { ...run, repository: null } },
      'run.repository',
    ],
  ])('marks malformed %s payloads (%#)', (event, payload, detail) => {
    const envelope = deliver(event, payload);
    expect(envelope.observation).toEqual({
      kind: 'unknown',
      reason: 'malformed_payload',
      detail,
    });
    expect(envelope.raw).toEqual(JSON.parse(JSON.stringify(payload)));
  });

  it.each([
    null,
    4,
    'text',
    [],
    { pull_request: [], run: 3 },
  ])('never throws for payload %j', (payload) => {
    for (const event of ['pull_request', 'push', 'workflow_run_success']) {
      expect(
        normalizeForgejoWebhook('d', event, payload).observation.kind,
      ).toBe('unknown');
    }
  });
});
