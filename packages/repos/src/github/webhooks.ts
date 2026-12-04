import { createHmac, timingSafeEqual } from 'node:crypto';
import { ForgeError, ForgeSignatureError } from '../forge/errors.js';
import type {
  CheckRun,
  ForgeActor,
  ForgeCommentRef,
  ForgeEventEnvelope,
  ForgeInstallationRef,
  ForgeObservation,
  ForgePullRequestCorrelation,
  ForgePullRequestRef,
  ForgeRepositoryRef,
  ForgeUnknownObservation,
} from '../forge/types.js';

export type GitHubWebhookHeaders =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Construction options for raw GitHub webhook verification. */
export interface GitHubWebhookVerifierOptions {
  /** Current secret first, followed by still-valid rotation secrets. */
  secrets: string | readonly string[];
  now?: () => Date;
}

function headerValue(
  headers: GitHubWebhookHeaders,
  requestedName: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(requestedName) ?? undefined;
  }
  const requested = requestedName.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== requested) continue;
    return typeof value === 'string' ? value : value?.[0];
  }
  return undefined;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// Payload values are never coerced with String()/Number(): a hostile object can
// make those throw, and a coerced placeholder is not an identity.
function identifier(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  }
  return optionalString(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function date(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp;
}

function malformed(detail: string): ForgeUnknownObservation {
  return { kind: 'unknown', reason: 'malformed_payload', detail };
}

function actor(value: unknown): ForgeActor | undefined {
  const data = object(value);
  const login = optionalString(data.login);
  if (!login) return undefined;
  return {
    id: identifier(data.id),
    login,
    type: optionalString(data.type),
  };
}

function repository(value: unknown): ForgeRepositoryRef | undefined {
  const data = object(value);
  const ownerData = object(data.owner);
  const fullName = optionalString(data.full_name);
  const name = optionalString(data.name);
  const owner = optionalString(ownerData.login);
  if (!name || (!owner && !fullName)) return undefined;
  const resolvedOwner = owner ?? fullName?.split('/')[0] ?? '';
  return {
    id: identifier(data.node_id),
    owner: resolvedOwner,
    name,
    fullName: fullName ?? `${resolvedOwner}/${name}`,
    defaultBranch: optionalString(data.default_branch),
    private: typeof data.private === 'boolean' ? data.private : undefined,
    url: optionalString(data.html_url),
  };
}

function installation(value: unknown): ForgeInstallationRef | undefined {
  const data = object(value);
  const id = identifier(data.id);
  if (!id) return undefined;
  const accountData = object(data.account);
  return {
    id,
    account: optionalString(accountData.login),
    repositorySelection:
      data.repository_selection === 'all' ||
      data.repository_selection === 'selected'
        ? data.repository_selection
        : undefined,
  };
}

function pullRequest(
  value: unknown,
): ForgePullRequestRef | ForgeUnknownObservation {
  const data = object(value);
  const head = object(data.head);
  const base = object(data.base);
  const number = positiveInteger(data.number);
  if (!number) return malformed('pull_request.number');
  const headSha = optionalString(head.sha);
  if (!headSha) return malformed('pull_request.head.sha');
  return {
    id: identifier(data.node_id),
    number,
    state: data.state === 'closed' ? 'closed' : 'open',
    draft: typeof data.draft === 'boolean' ? data.draft : undefined,
    headSha,
    headRef: optionalString(head.ref),
    baseSha: optionalString(base.sha),
    baseRef: optionalString(base.ref),
    merged: typeof data.merged === 'boolean' ? data.merged : undefined,
    mergeCommitSha: optionalString(data.merge_commit_sha),
    url: optionalString(data.html_url),
  };
}

/**
 * Reads the `pull_requests[]` associations of check and workflow-run payloads.
 * Entries without a usable number are skipped (the head SHA still correlates the
 * event), as are entries based in another repository, whose numbers do not
 * identify pull requests here.
 */
function associatedPullRequests(
  value: unknown,
  repositoryId: unknown,
): ForgePullRequestCorrelation[] {
  if (!Array.isArray(value)) return [];
  const eventRepository = identifier(repositoryId);
  return value.flatMap((entry) => {
    const data = object(entry);
    const head = object(data.head);
    const base = object(data.base);
    const baseRepository = identifier(object(base.repo).id);
    const number = positiveInteger(data.number);
    if (
      !number ||
      (eventRepository && baseRepository && eventRepository !== baseRepository)
    ) {
      return [];
    }
    return [
      {
        number,
        headSha: optionalString(head.sha),
        headRef: optionalString(head.ref),
        baseSha: optionalString(base.sha),
        baseRef: optionalString(base.ref),
      },
    ];
  });
}

function checkObservation(
  event: 'check_run' | 'check_suite',
  payload: Record<string, unknown>,
): ForgeObservation {
  const data = object(payload[event]);
  const app = object(data.app);
  const id = identifier(data.id) ?? identifier(data.node_id);
  if (!id) return malformed(`${event}.id`);
  const headSha = optionalString(data.head_sha);
  if (!headSha) return malformed(`${event}.head_sha`);
  const check: CheckRun = {
    id,
    name:
      optionalString(data.name) ?? optionalString(app.name) ?? 'check_suite',
    headSha,
    status: (optionalString(data.status) ?? 'queued') as CheckRun['status'],
    conclusion: optionalString(data.conclusion) as CheckRun['conclusion'],
    detailsUrl: optionalString(data.details_url),
    externalId: optionalString(data.external_id),
    startedAt: date(data.started_at),
    completedAt: date(data.completed_at),
    raw: data,
  };
  return {
    kind: 'check',
    check,
    pullRequests: associatedPullRequests(
      data.pull_requests,
      object(payload.repository).id,
    ),
  };
}

function workflowRunObservation(
  payload: Record<string, unknown>,
): ForgeObservation {
  const data = object(payload.workflow_run);
  const id = identifier(data.id);
  if (!id) return malformed('workflow_run.id');
  const headSha = optionalString(data.head_sha);
  if (!headSha) return malformed('workflow_run.head_sha');
  return {
    kind: 'workflow_run',
    workflowRun: {
      id,
      name:
        optionalString(data.name) ??
        optionalString(object(payload.workflow).name) ??
        '',
      workflowId: identifier(data.workflow_id),
      headSha,
      headBranch: optionalString(data.head_branch),
      event: optionalString(data.event),
      status: optionalString(data.status) ?? '',
      conclusion: optionalString(data.conclusion),
      runNumber: positiveInteger(data.run_number),
      runAttempt: positiveInteger(data.run_attempt),
      createdAt: date(data.created_at),
      updatedAt: date(data.updated_at),
      url: optionalString(data.html_url),
    },
    pullRequests: associatedPullRequests(
      data.pull_requests,
      object(payload.repository).id,
    ),
  };
}

function commentRef(value: unknown, id: string): ForgeCommentRef {
  const data = object(value);
  return {
    id,
    body: optionalString(data.body),
    author: actor(data.user),
    createdAt: date(data.created_at),
    updatedAt: date(data.updated_at),
    url: optionalString(data.html_url),
  };
}

function occurrence(payload: Record<string, unknown>): Date | undefined {
  const candidates = [
    object(payload.review).submitted_at,
    object(payload.check_run).completed_at,
    object(payload.check_run).started_at,
    object(payload.check_suite).updated_at,
    object(payload.check_suite).created_at,
    object(payload.workflow_run).updated_at,
    object(payload.workflow_run).created_at,
    object(payload.comment).updated_at,
    object(payload.comment).created_at,
    payload.created_at,
    object(payload.status).created_at,
    object(payload.deployment_status).created_at,
    object(payload.deployment).created_at,
    object(payload.pull_request).updated_at,
    object(payload.head_commit).timestamp,
    object(object(payload.merge_group).head_commit).timestamp,
  ];
  for (const candidate of candidates) {
    const timestamp = date(candidate);
    if (timestamp) return timestamp;
  }
  return undefined;
}

function normalizeObservation(
  event: string,
  payload: Record<string, unknown>,
  action?: string,
): ForgeObservation {
  if (event === 'ping') {
    return {
      kind: 'availability',
      available: true,
      message: optionalString(payload.zen),
    };
  }
  if (event === 'installation' || event === 'installation_repositories') {
    const installationRef = installation(payload.installation);
    if (!installationRef) return malformed('installation.id');
    const repositories = [
      ...(Array.isArray(payload.repositories) ? payload.repositories : []),
      ...(Array.isArray(payload.repositories_added)
        ? payload.repositories_added
        : []),
      ...(Array.isArray(payload.repositories_removed)
        ? payload.repositories_removed
        : []),
    ]
      .map(repository)
      .filter((item): item is ForgeRepositoryRef => item !== undefined);
    return {
      kind: 'installation',
      installation: installationRef,
      repositories,
    };
  }
  if (event === 'repository') {
    const repositoryRef = repository(payload.repository);
    return repositoryRef
      ? { kind: 'repository', repository: repositoryRef }
      : malformed('repository');
  }
  if (event === 'pull_request') {
    const pullRequestRef = pullRequest(payload.pull_request);
    if ('kind' in pullRequestRef) return pullRequestRef;
    if (action === 'closed' && pullRequestRef.merged) {
      return {
        kind: 'merge',
        pullRequest: pullRequestRef,
        mergeCommitSha: pullRequestRef.mergeCommitSha,
      };
    }
    const beforeSha = optionalString(payload.before);
    const afterSha = optionalString(payload.after);
    return {
      kind: 'pull_request',
      pullRequest: pullRequestRef,
      ...(action === 'synchronize' && beforeSha && afterSha
        ? { headTransition: { beforeSha, afterSha } }
        : {}),
    };
  }
  if (event === 'pull_request_review') {
    const pullRequestRef = pullRequest(payload.pull_request);
    if ('kind' in pullRequestRef) return pullRequestRef;
    const review = object(payload.review);
    const id = identifier(review.id) ?? identifier(review.node_id);
    if (!id) return malformed('review.id');
    return {
      kind: 'review',
      pullRequest: pullRequestRef,
      review: {
        id,
        state: optionalString(review.state) ?? '',
        body: optionalString(review.body),
        commitSha: optionalString(review.commit_id),
        submittedAt: date(review.submitted_at),
        author: actor(review.user),
      },
    };
  }
  if (event === 'pull_request_review_comment') {
    const pullRequestRef = pullRequest(payload.pull_request);
    if ('kind' in pullRequestRef) return pullRequestRef;
    const comment = object(payload.comment);
    const id = identifier(comment.id);
    if (!id) return malformed('comment.id');
    return {
      kind: 'review_comment',
      pullRequest: pullRequestRef,
      comment: {
        ...commentRef(comment, id),
        path: optionalString(comment.path),
        commitSha: optionalString(comment.commit_id),
        originalCommitSha: optionalString(comment.original_commit_id),
        reviewId: identifier(comment.pull_request_review_id),
        inReplyToId: identifier(comment.in_reply_to_id),
      },
    };
  }
  if (event === 'issue_comment') {
    const issue = object(payload.issue);
    const number = positiveInteger(issue.number);
    if (!number) return malformed('issue.number');
    const id = identifier(object(payload.comment).id);
    if (!id) return malformed('comment.id');
    return {
      kind: 'comment',
      subject: {
        // GitHub marks a pull request's conversation with `issue.pull_request`.
        type:
          typeof issue.pull_request === 'object' && issue.pull_request !== null
            ? 'pull_request'
            : 'issue',
        number,
      },
      comment: commentRef(payload.comment, id),
    };
  }
  if (event === 'push') {
    const ref = optionalString(payload.ref);
    if (!ref) return malformed('ref');
    const afterSha = optionalString(payload.after);
    if (!afterSha) return malformed('after');
    return {
      kind: 'push',
      ref,
      beforeSha: optionalString(payload.before),
      afterSha,
      forced: typeof payload.forced === 'boolean' ? payload.forced : undefined,
      created:
        typeof payload.created === 'boolean' ? payload.created : undefined,
      deleted:
        typeof payload.deleted === 'boolean' ? payload.deleted : undefined,
    };
  }
  if (event === 'status') {
    const sha = optionalString(payload.sha);
    if (!sha) return malformed('sha');
    return {
      kind: 'status',
      status: {
        id: identifier(payload.id) ?? '',
        sha,
        state: optionalString(payload.state) ?? '',
        context: optionalString(payload.context) ?? '',
        description: optionalString(payload.description),
        targetUrl: optionalString(payload.target_url),
        createdAt: date(payload.created_at),
        raw: payload,
      },
    };
  }
  if (event === 'check_run' || event === 'check_suite') {
    return checkObservation(event, payload);
  }
  if (event === 'workflow_run') {
    return workflowRunObservation(payload);
  }
  if (event === 'merge_group') {
    const mergeGroup = object(payload.merge_group);
    const headSha = optionalString(mergeGroup.head_sha);
    if (!headSha) return malformed('merge_group.head_sha');
    return {
      kind: 'merge_group',
      headSha,
      headRef: optionalString(mergeGroup.head_ref),
      baseSha: optionalString(mergeGroup.base_sha),
      baseRef: optionalString(mergeGroup.base_ref),
    };
  }
  if (event === 'deployment' || event === 'deployment_status') {
    const deployment = object(payload.deployment);
    const deploymentStatus = object(payload.deployment_status);
    const id = identifier(deployment.id);
    if (!id) return malformed('deployment.id');
    return {
      kind: 'deployment',
      deployment: {
        id,
        sha: optionalString(deployment.sha),
        ref: optionalString(deployment.ref),
        environment:
          optionalString(deploymentStatus.environment) ??
          optionalString(deployment.environment),
        state: optionalString(deploymentStatus.state),
        url:
          optionalString(deploymentStatus.environment_url) ??
          optionalString(deploymentStatus.target_url),
      },
    };
  }
  return { kind: 'unknown', reason: 'unsupported_event' };
}

/**
 * Normalizes one already-verified GitHub payload.
 * @param deliveryId Stable provider delivery identity.
 * @param event GitHub event header value.
 * @param raw Parsed provider payload.
 * @param receivedAt Local receipt timestamp.
 * @returns A provider-neutral event envelope preserving the parsed payload.
 * Unsupported events, and recognized events missing identity needed for
 * correlation, yield an `unknown` observation with a `reason` instead of
 * throwing. `occurredAt` is informational and does not order deliveries.
 */
export function normalizeGitHubWebhook(
  deliveryId: string,
  event: string,
  raw: unknown,
  receivedAt = new Date(),
): ForgeEventEnvelope {
  const payload = object(raw);
  const action = optionalString(payload.action);
  return {
    provider: 'github',
    deliveryId,
    event,
    action,
    occurredAt: occurrence(payload),
    receivedAt,
    installation: installation(payload.installation),
    repository: repository(payload.repository),
    actor: actor(payload.sender),
    observation: normalizeObservation(event, payload, action),
    raw,
  };
}

/** Verifies GitHub webhook signatures and normalizes verified deliveries. */
export class GitHubWebhookVerifier {
  private readonly secrets: readonly string[];
  private readonly now: () => Date;

  /**
   * Creates a verifier with a current secret and optional rotation secrets.
   * @param options Current/rotation secrets and optional clock.
   * @throws {ForgeError} When no non-empty secret is configured.
   */
  constructor(options: GitHubWebhookVerifierOptions) {
    this.secrets =
      typeof options.secrets === 'string'
        ? [options.secrets]
        : [...options.secrets];
    if (this.secrets.length === 0 || this.secrets.some((secret) => !secret)) {
      throw new ForgeError(
        'At least one non-empty GitHub webhook secret is required',
        'CONFIGURATION_ERROR',
        { provider: 'github' },
      );
    }
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Verifies unchanged provider bytes with constant-time comparisons.
   * @param rawBody Exact bytes received from the HTTP server.
   * @param signature GitHub SHA-256 signature header.
   * @returns Index of the configured secret that matched.
   * @throws {ForgeSignatureError} When the signature is missing or invalid.
   */
  verify(rawBody: Uint8Array, signature: string | undefined): number {
    if (!signature?.startsWith('sha256=')) throw new ForgeSignatureError();
    const suppliedHex = signature.slice('sha256='.length);
    if (!/^[a-fA-F0-9]{64}$/.test(suppliedHex)) {
      throw new ForgeSignatureError();
    }
    const supplied = Buffer.from(suppliedHex, 'hex');
    let matchedIndex = -1;
    this.secrets.forEach((secret, index) => {
      const expected = createHmac('sha256', secret).update(rawBody).digest();
      if (timingSafeEqual(expected, supplied)) matchedIndex = index;
    });
    if (matchedIndex === -1) throw new ForgeSignatureError();
    return matchedIndex;
  }

  /**
   * Verifies raw bytes before decoding and normalizes the delivery.
   * @param rawBody Exact bytes received from the HTTP server.
   * @param headers Case-insensitive GitHub delivery headers.
   * @returns Verified normalized delivery.
   * @throws {ForgeError} For invalid signatures, headers, UTF-8, or JSON.
   */
  verifyAndNormalize(
    rawBody: Uint8Array,
    headers: GitHubWebhookHeaders,
  ): ForgeEventEnvelope {
    this.verify(rawBody, headerValue(headers, 'x-hub-signature-256'));
    const deliveryId = headerValue(headers, 'x-github-delivery');
    const event = headerValue(headers, 'x-github-event');
    if (!deliveryId || !event) {
      throw new ForgeError(
        'GitHub delivery identity and event headers are required',
        'INVALID_INPUT',
        { provider: 'github' },
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(rawBody),
      );
    } catch (cause) {
      throw new ForgeError(
        'GitHub webhook body is not valid UTF-8 JSON',
        'INVALID_INPUT',
        { cause, provider: 'github' },
      );
    }
    return normalizeGitHubWebhook(deliveryId, event, payload, this.now());
  }
}
