/**
 * Forgejo webhook verification and normalization.
 *
 * Headers, event names, and payload shapes were verified against Forgejo
 * v17.0.2: `services/webhook/shared/payloader.go`, `modules/webhook/type.go`,
 * `services/webhook/notifier.go`, and `modules/structs/{hook,action}.go`.
 * Forgejo sends no webhook for commit statuses, review dismissal, or
 * conversation resolution.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ForgeError, ForgeSignatureError } from '../forge/errors.js';
import type {
  ForgeActor,
  ForgeEventEnvelope,
  ForgeObservation,
  ForgePullRequestCorrelation,
  ForgePullRequestRef,
  ForgeUnknownObservation,
} from '../forge/types.js';
import {
  isPositiveInteger,
  isRecord,
  optionalDate,
  optionalString,
  pullRequestRef,
  record,
  repositoryRef,
} from './shared.js';

/** Case-insensitive delivery headers as received from an HTTP server. */
export type ForgejoWebhookHeaders =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Construction options for raw Forgejo webhook verification. */
export interface ForgejoWebhookVerifierOptions {
  /** Current secret first, followed by still-valid rotation secrets. */
  secrets: string | readonly string[];
  now?: () => Date;
}

type ReviewState = 'approved' | 'changes_requested' | 'commented';

/** `X-Forgejo-Event-Type` values of submitted reviews. */
const REVIEW_TYPES: ReadonlyMap<string, ReviewState> = new Map([
  ['pull_request_review_approved', 'approved'],
  ['pull_request_review_rejected', 'changes_requested'],
  ['pull_request_review_comment', 'commented'],
]);

/**
 * `X-Forgejo-Event` values of submitted reviews. Note that the event
 * `pull_request_comment` is a review, while a conversation comment arrives as
 * event `issue_comment` with event type `pull_request_comment`.
 */
const REVIEW_EVENTS: ReadonlyMap<string, ReviewState> = new Map([
  ['pull_request_approved', 'approved'],
  ['pull_request_rejected', 'changes_requested'],
  ['pull_request_comment', 'commented'],
]);

const RUN_EVENTS: ReadonlySet<string> = new Set([
  'action_run_failure',
  'action_run_success',
  'workflow_run_blocked',
  'workflow_run_cancelled',
  'workflow_run_failure',
  'workflow_run_running',
  'workflow_run_skipped',
  'workflow_run_success',
  'workflow_run_waiting',
]);

function malformed(detail: string): ForgeUnknownObservation {
  return { kind: 'unknown', reason: 'malformed_payload', detail };
}

function actor(value: unknown): ForgeActor | undefined {
  const data = record(value);
  const login = optionalString(data.login);
  if (!login) return undefined;
  return {
    id: isPositiveInteger(data.id) ? String(data.id) : undefined,
    login,
  };
}

function pullRequest(
  payload: Record<string, unknown>,
): ForgePullRequestRef | ForgeUnknownObservation {
  const data = record(payload.pull_request);
  if (
    !isPositiveInteger(data.number) ||
    (payload.number !== undefined && payload.number !== data.number)
  ) {
    return malformed('pull_request.number');
  }
  if (!optionalString(record(data.head).sha)) {
    return malformed('pull_request.head.sha');
  }
  return pullRequestRef(data);
}

function review(
  payload: Record<string, unknown>,
  state: ReviewState,
): ForgeObservation {
  const data = record(payload.review);
  if (!isRecord(payload.review)) return malformed('review');
  const declared = optionalString(data.type);
  if (declared !== undefined && REVIEW_TYPES.get(declared) !== state) {
    return malformed('review.type');
  }
  const ref = pullRequest(payload);
  if ('kind' in ref) return ref;
  return {
    kind: 'review',
    pullRequest: ref,
    review: {
      // Forgejo review deliveries carry no review id, commit, or timestamp.
      id: '',
      state,
      body: optionalString(data.content),
      author: actor(payload.sender),
    },
  };
}

function comment(
  payload: Record<string, unknown>,
  eventType: string | undefined,
): ForgeObservation {
  const issue = record(payload.issue);
  if (!isPositiveInteger(issue.number)) return malformed('issue.number');
  const data = record(payload.comment);
  if (!isPositiveInteger(data.id)) return malformed('comment.id');
  const onPullRequest =
    payload.is_pull === true ||
    isRecord(payload.pull_request) ||
    isRecord(issue.pull_request) ||
    eventType === 'pull_request_comment';
  return {
    kind: 'comment',
    subject: {
      type: onPullRequest ? 'pull_request' : 'issue',
      number: issue.number,
    },
    comment: {
      id: String(data.id),
      body: optionalString(data.body),
      author: actor(data.user),
      createdAt: optionalDate(data.created_at),
      updatedAt: optionalDate(data.updated_at),
      url: optionalString(data.html_url),
    },
  };
}

/** Associations from the JSON-encoded payload that triggered a run. */
function runPullRequests(
  run: Record<string, unknown>,
): ForgePullRequestCorrelation[] {
  if (typeof run.event_payload === 'string') {
    let trigger: unknown;
    try {
      trigger = JSON.parse(run.event_payload);
    } catch {
      trigger = undefined;
    }
    const data = record(record(trigger).pull_request);
    if (isPositiveInteger(data.number)) {
      const ref = pullRequestRef(data);
      return [
        {
          number: ref.number,
          headSha: ref.headSha || undefined,
          headRef: ref.headRef,
          baseSha: ref.baseSha,
          baseRef: ref.baseRef,
        },
      ];
    }
  }
  // `prettyref` of a pull-request ref is `#N`.
  const match = /^#([1-9]\d{0,14})$/.exec(optionalString(run.prettyref) ?? '');
  return match ? [{ number: Number(match[1]) }] : [];
}

function workflowRun(payload: Record<string, unknown>): ForgeObservation {
  const run = record(payload.run);
  if (!isPositiveInteger(run.id)) return malformed('run.id');
  const headSha = optionalString(run.commit_sha);
  if (!headSha) return malformed('run.commit_sha');
  if (!repositoryRef(run.repository)) return malformed('run.repository');
  const status = optionalString(run.status) ?? 'unknown';
  const completed = ['success', 'failure', 'cancelled', 'skipped'].includes(
    status,
  );
  const prettyRef = optionalString(run.prettyref);
  const workflowId = optionalString(run.workflow_id);
  return {
    kind: 'workflow_run',
    workflowRun: {
      id: String(run.id),
      name: workflowId ?? optionalString(run.title) ?? '',
      workflowId,
      headSha,
      headBranch: prettyRef?.startsWith('#') ? undefined : prettyRef,
      event: optionalString(run.trigger_event) ?? optionalString(run.event),
      status: completed
        ? 'completed'
        : status === 'running'
          ? 'in_progress'
          : status === 'waiting' || status === 'blocked'
            ? 'queued'
            : status,
      conclusion: completed ? status : undefined,
      runNumber: isPositiveInteger(run.index_in_repo)
        ? run.index_in_repo
        : undefined,
      createdAt: optionalDate(run.created),
      updatedAt: optionalDate(run.updated),
      url: optionalString(run.html_url),
    },
    pullRequests: runPullRequests(run),
  };
}

function push(payload: Record<string, unknown>): ForgeObservation {
  const ref = optionalString(payload.ref);
  if (!ref) return malformed('ref');
  const afterSha = optionalString(payload.after);
  if (!afterSha) return malformed('after');
  const beforeSha = optionalString(payload.before);
  return {
    kind: 'push',
    ref,
    beforeSha,
    afterSha,
    created: beforeSha === undefined ? undefined : /^0+$/.test(beforeSha),
    deleted: /^0+$/.test(afterSha),
  };
}

function pullRequestEvent(
  payload: Record<string, unknown>,
  action: string | undefined,
): ForgeObservation {
  const ref = pullRequest(payload);
  if ('kind' in ref) return ref;
  return action === 'closed' && ref.merged
    ? { kind: 'merge', pullRequest: ref, mergeCommitSha: ref.mergeCommitSha }
    : { kind: 'pull_request', pullRequest: ref };
}

function normalizeObservation(
  event: string,
  eventType: string | undefined,
  payload: Record<string, unknown>,
): ForgeObservation {
  if (RUN_EVENTS.has(event)) return workflowRun(payload);
  const reviewState =
    REVIEW_TYPES.get(eventType ?? '') ?? REVIEW_EVENTS.get(event);
  const repositoryScoped =
    reviewState !== undefined ||
    event === 'pull_request' ||
    event === 'issue_comment' ||
    event === 'push' ||
    event === 'repository';
  if (!repositoryScoped) {
    return { kind: 'unknown', reason: 'unsupported_event' };
  }
  const repository = repositoryRef(payload.repository);
  if (!repository) return malformed('repository');
  if (reviewState !== undefined) return review(payload, reviewState);
  if (event === 'pull_request') {
    return pullRequestEvent(payload, optionalString(payload.action));
  }
  if (event === 'issue_comment') return comment(payload, eventType);
  if (event === 'push') return push(payload);
  return { kind: 'repository', repository };
}

function occurrence(payload: Record<string, unknown>): Date | undefined {
  for (const candidate of [
    record(payload.comment).updated_at,
    record(payload.comment).created_at,
    record(payload.run).updated,
    record(payload.pull_request).updated_at,
    record(payload.head_commit).timestamp,
  ]) {
    const date = optionalDate(candidate);
    if (date) return date;
  }
  return undefined;
}

/**
 * Normalizes one already-verified Forgejo payload.
 * @param deliveryId Stable provider delivery identity.
 * @param event `X-Forgejo-Event` header value.
 * @param raw Parsed provider payload.
 * @param receivedAt Local receipt timestamp.
 * @param eventType `X-Forgejo-Event-Type` header value, when available.
 * @returns A provider-neutral envelope preserving the parsed payload.
 * Unsupported events, and recognized events missing identity needed for
 * correlation, yield an `unknown` observation with a reason; this never throws.
 */
export function normalizeForgejoWebhook(
  deliveryId: string,
  event: string,
  raw: unknown,
  receivedAt = new Date(),
  eventType?: string,
): ForgeEventEnvelope {
  const payload = record(raw);
  return {
    provider: 'forgejo',
    deliveryId,
    event,
    action: optionalString(payload.action),
    occurredAt: occurrence(payload),
    receivedAt,
    // Action run payloads carry the repository only inside `run`.
    repository:
      repositoryRef(payload.repository) ??
      repositoryRef(record(payload.run).repository),
    actor: actor(payload.sender),
    observation: normalizeObservation(event, eventType, payload),
    raw,
  };
}

function headerValue(
  headers: ForgejoWebhookHeaders,
  names: readonly string[],
): string | undefined {
  for (const requested of names) {
    let value: string | undefined;
    if (headers instanceof Headers) {
      value = headers.get(requested) ?? undefined;
    } else {
      for (const [name, entry] of Object.entries(headers)) {
        if (name.toLowerCase() !== requested) continue;
        value = typeof entry === 'string' ? entry : entry?.[0];
        break;
      }
    }
    if (value) return value;
  }
  return undefined;
}

/**
 * Verifies Forgejo deliveries over unchanged request bytes. Webhooks must use
 * the `application/json` content type: Forgejo signs the JSON document, so
 * form-encoded deliveries do not verify.
 */
export class ForgejoWebhookVerifier {
  private readonly secrets: readonly string[];
  private readonly now: () => Date;

  /**
   * Creates a verifier with a current secret and optional rotation secrets.
   * @param options Current/rotation secrets and optional clock.
   * @throws {ForgeError} When no non-empty secret is configured.
   */
  constructor(options: ForgejoWebhookVerifierOptions) {
    this.secrets =
      typeof options.secrets === 'string'
        ? [options.secrets]
        : [...options.secrets];
    if (this.secrets.length === 0 || this.secrets.some((secret) => !secret)) {
      throw new ForgeError(
        'At least one non-empty Forgejo webhook secret is required',
        'CONFIGURATION_ERROR',
        { provider: 'forgejo' },
      );
    }
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Verifies unchanged provider bytes with constant-time comparisons.
   * @param rawBody Exact bytes received from the HTTP server.
   * @param signature Hex HMAC-SHA256, bare (`X-Forgejo-Signature`,
   * `X-Gitea-Signature`) or `sha256=` prefixed (`X-Hub-Signature-256`).
   * @returns Index of the configured secret that matched.
   * @throws {ForgeSignatureError} When the signature is missing or invalid.
   */
  verify(rawBody: Uint8Array, signature: string | undefined): number {
    const match = /^(?:sha256=)?([a-fA-F0-9]{64})$/.exec(signature ?? '');
    if (!match?.[1]) throw new ForgeSignatureError();
    const supplied = Buffer.from(match[1], 'hex');
    let matchedIndex = -1;
    this.secrets.forEach((secret, index) => {
      const expected = createHmac('sha256', secret).update(rawBody).digest();
      if (timingSafeEqual(expected, supplied)) matchedIndex = index;
    });
    if (matchedIndex === -1) throw new ForgeSignatureError();
    return matchedIndex;
  }

  /**
   * Verifies raw bytes before decoding and normalizing the delivery.
   * @param rawBody Exact bytes received from the HTTP server.
   * @param headers Case-insensitive Forgejo (or Gitea-compatible) headers.
   * @returns Verified normalized delivery.
   * @throws {ForgeError} For invalid signatures, headers, UTF-8, or JSON.
   */
  verifyAndNormalize(
    rawBody: Uint8Array,
    headers: ForgejoWebhookHeaders,
  ): ForgeEventEnvelope {
    this.verify(
      rawBody,
      headerValue(headers, [
        'x-forgejo-signature',
        'x-gitea-signature',
        'x-hub-signature-256',
      ]),
    );
    const deliveryId = headerValue(headers, [
      'x-forgejo-delivery',
      'x-gitea-delivery',
    ]);
    const event = headerValue(headers, ['x-forgejo-event', 'x-gitea-event']);
    if (!deliveryId || !event) {
      throw new ForgeError(
        'Forgejo delivery identity and event headers are required',
        'INVALID_INPUT',
        { provider: 'forgejo' },
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(rawBody),
      );
    } catch (cause) {
      throw new ForgeError(
        'Forgejo webhook body is not valid UTF-8 JSON',
        'INVALID_INPUT',
        { cause, provider: 'forgejo' },
      );
    }
    return normalizeForgejoWebhook(
      deliveryId,
      event,
      payload,
      this.now(),
      headerValue(headers, ['x-forgejo-event-type', 'x-gitea-event-type']),
    );
  }
}
