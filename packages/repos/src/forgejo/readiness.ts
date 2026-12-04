/**
 * Authoritative pull-request facts read from Forgejo.
 *
 * Behaviour mirrored here was verified against Forgejo v17.0.2:
 * `services/pull/commit_status.go` (required-context globs and state
 * precedence), `services/pull/{check,merge}.go` and `models/issues/pull.go`
 * (merge blockers), `services/convert/{convert,pull,pull_review}.go` (payload
 * shapes), and `routers/api/v1/api.go` (endpoint permissions).
 */
import { ForgeError } from '../forge/errors.js';
import type {
  ForgeFact,
  ForgeHeadCheck,
  ForgeMergeabilityFact,
  ForgePullRequestFacts,
  ForgeRequiredCheck,
  ForgeRequiredChecksFact,
  ForgeReviewsFact,
  ForgeReviewThreadsFact,
} from '../forge/readiness-types.js';
import type { ForgeTransport } from '../forge/types.js';
import {
  ForgejoIncompleteReadError,
  isCount,
  isPositiveInteger,
  isRecord,
  optionalDate,
  optionalString,
  paginateForgejo,
  providerError,
  pullRequestRef,
  record,
} from './shared.js';

/** Repository binding used to read facts. */
export interface ForgejoReadinessContext {
  transport: ForgeTransport;
  /** `owner/name`. */
  repository: string;
  /** Encoded `/repos/{owner}/{repo}` API path. */
  repositoryPath: string;
  maxPages: number;
  signal?: AbortSignal;
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

interface PullSnapshot {
  pullRequest: ForgePullRequestFacts['pullRequest'] & { baseRef: string };
  mergeable?: boolean;
  mergeBase?: string;
  archived: boolean;
}

/** Fields of the full rule, which only repository administrators can read. */
interface ProtectionRule {
  enableStatusCheck: boolean;
  contexts: string[];
  requiredApprovals: number;
  blockOnOfficialReviewRequests: boolean;
  blockOnOutdatedBranch: boolean;
  ignoreStaleApprovals: boolean;
  requireSignedCommits: boolean;
  protectedFilePatterns: string;
}

type Protection =
  | { protected: false }
  | {
      protected: true;
      enableStatusCheck: boolean;
      contexts: string[];
      requiredApprovals: number;
      rule: Read<ProtectionRule>;
    };

interface Review {
  id: number;
  state: string;
  official: boolean;
  dismissed: boolean;
  stale: boolean;
  commentsCount: number;
  reviewer?: string;
}

interface Conversation {
  /** Identity of the conversation's first comment. */
  id: number;
  created: number;
  resolved: boolean;
}

const REVIEW_STATES: ReadonlySet<string> = new Set([
  'APPROVED',
  'COMMENT',
  'PENDING',
  'REQUEST_CHANGES',
  'REQUEST_REVIEW',
]);

function readable<T>(value: T): Read<T> {
  return { ok: true, value };
}

function unreadable<T>(reason: string): Read<T> {
  return { ok: false, reason };
}

function known<T>(value: T): ForgeFact<T> {
  return { status: 'known', value };
}

function unknown<T>(reason: string): ForgeFact<T> {
  return { status: 'unknown', reason };
}

/**
 * Turns "this caller cannot read that" and incomplete listings into an unknown
 * fact. Authentication, rate-limit, transport, and provider failures throw.
 */
async function attempt<T>(
  what: string,
  read: () => Promise<Read<T>>,
): Promise<Read<T>> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ForgejoIncompleteReadError) {
      return unreadable(`${what}: ${error.message}`);
    }
    if (
      error instanceof ForgeError &&
      error.code !== 'RATE_LIMITED' &&
      error.code !== 'AUTHENTICATION_FAILED' &&
      (error.status === 403 || error.status === 404)
    ) {
      return unreadable(`${what} not readable (HTTP ${error.status})`);
    }
    throw error;
  }
}

async function get(
  context: ForgejoReadinessContext,
  path: string,
): Promise<unknown> {
  const response = await context.transport.request({
    method: 'GET',
    path: `${context.repositoryPath}${path}`,
    signal: context.signal,
  });
  return response.data;
}

function list(
  context: ForgejoReadinessContext,
  path: string,
  missingIsEmpty = false,
) {
  return paginateForgejo(
    context.transport,
    `${context.repositoryPath}${path}`,
    {
      maxPages: context.maxPages,
      signal: context.signal,
      missingIsEmpty,
    },
  );
}

async function readPullRequest(
  context: ForgejoReadinessContext,
  number: number,
): Promise<PullSnapshot> {
  const data = record(await get(context, `/pulls/${number}`));
  const ref = pullRequestRef(data);
  const base = record(data.base);
  const baseRepository = record(base.repo);
  const baseName = optionalString(baseRepository.full_name);
  if (
    ref.number !== number ||
    (data.state !== 'open' && data.state !== 'closed') ||
    typeof data.merged !== 'boolean' ||
    typeof data.draft !== 'boolean' ||
    ref.headSha === '' ||
    ref.baseRef === undefined ||
    baseName?.toLowerCase() !== context.repository.toLowerCase()
  ) {
    throw providerError('Forgejo returned a malformed pull request');
  }
  return {
    pullRequest: {
      number,
      state: data.state,
      merged: data.merged,
      draft: data.draft,
      headSha: ref.headSha,
      headRef: ref.headRef,
      baseSha: ref.baseSha,
      baseRef: ref.baseRef,
      url: ref.url,
    },
    mergeable: typeof data.mergeable === 'boolean' ? data.mergeable : undefined,
    mergeBase: optionalString(data.merge_base),
    archived: baseRepository.archived === true,
  };
}

/** Go encodes an empty context list as `null`. */
function contextList(value: unknown): string[] | undefined {
  if (value === null) return [];
  return Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && item !== '')
    ? (value as string[])
    : undefined;
}

function parseRule(value: Record<string, unknown>): Read<ProtectionRule> {
  const contexts = contextList(value.status_check_contexts);
  if (
    contexts === undefined ||
    typeof value.enable_status_check !== 'boolean' ||
    !isCount(value.required_approvals) ||
    typeof value.block_on_official_review_requests !== 'boolean' ||
    typeof value.block_on_outdated_branch !== 'boolean' ||
    typeof value.ignore_stale_approvals !== 'boolean' ||
    typeof value.require_signed_commits !== 'boolean' ||
    typeof value.protected_file_patterns !== 'string'
  ) {
    return unreadable('branch protection rule is malformed');
  }
  return readable({
    enableStatusCheck: value.enable_status_check,
    contexts,
    requiredApprovals: value.required_approvals,
    blockOnOfficialReviewRequests: value.block_on_official_review_requests,
    blockOnOutdatedBranch: value.block_on_outdated_branch,
    ignoreStaleApprovals: value.ignore_stale_approvals,
    requireSignedCommits: value.require_signed_commits,
    protectedFilePatterns: value.protected_file_patterns,
  });
}

async function readRule(
  context: ForgejoReadinessContext,
  name: string | undefined,
): Promise<Read<ProtectionRule>> {
  // The branch endpoint names the effective rule only to repository admins.
  if (name === undefined) {
    return unreadable(
      'full branch protection rule requires repository admin access',
    );
  }
  return attempt('branch protection rules', async () => {
    const rules = await get(context, '/branch_protections');
    if (!Array.isArray(rules)) {
      return unreadable('branch protection rules are malformed');
    }
    const rule = rules.filter(isRecord).find((item) => item.rule_name === name);
    return rule === undefined
      ? unreadable('effective branch protection rule was not found')
      : parseRule(rule);
  });
}

/** Effective protection of the base branch, as Forgejo resolves it. */
function readProtection(
  context: ForgejoReadinessContext,
  baseRef: string,
): Promise<Read<Protection>> {
  return attempt('base branch', async () => {
    const path = baseRef.split('/').map(encodeURIComponent).join('/');
    const branch = record(await get(context, `/branches/${path}`));
    if (branch.name !== baseRef || typeof branch.protected !== 'boolean') {
      return unreadable('base branch response is malformed');
    }
    if (!branch.protected) return readable({ protected: false });
    const contexts = contextList(branch.status_check_contexts);
    if (
      contexts === undefined ||
      typeof branch.enable_status_check !== 'boolean' ||
      !isCount(branch.required_approvals)
    ) {
      return unreadable('base branch protection is malformed');
    }
    return readable({
      protected: true,
      enableStatusCheck: branch.enable_status_check,
      contexts,
      requiredApprovals: branch.required_approvals,
      rule: await readRule(
        context,
        optionalString(branch.effective_branch_protection_name),
      ),
    });
  });
}

/** Union of the contexts from every source that enables status checks. */
function requirements(protection: Protection): Read<{
  required: ForgeRequiredCheck[];
  anyStatus: boolean;
}> {
  if (!protection.protected) {
    return readable({ required: [], anyStatus: false });
  }
  const sources = [
    protection,
    ...(protection.rule.ok ? [protection.rule.value] : []),
  ].filter((source) => source.enableStatusCheck);
  const contexts = new Set(sources.flatMap((source) => source.contexts));
  // With status checks enabled and no contexts, Forgejo requires at least one
  // status and every status to pass.
  const anyStatus = sources.some((source) => source.contexts.length === 0);
  if (anyStatus) contexts.add('*');
  const required: ForgeRequiredCheck[] = [];
  for (const name of contexts) {
    // Forgejo compiles contexts with gobwas/glob; only `*` and `?` are
    // reproduced, so classes, alternates, and escapes fail closed.
    if (/[[\]{}\\]/.test(name)) {
      return unreadable('required context uses unsupported glob syntax');
    }
    required.push(
      /[*?]/.test(name) ? { context: name, match: 'glob' } : { context: name },
    );
  }
  return readable({ required, anyStatus });
}

function statusState(value: string): ForgeHeadCheck['state'] {
  // `skipped` does not worsen a required context; `warning` blocks it.
  if (value === 'success' || value === 'skipped') return 'success';
  if (value === 'failure' || value === 'error' || value === 'warning') {
    return 'failure';
  }
  return 'pending';
}

function readHeadStatuses(
  context: ForgejoReadinessContext,
  headSha: string,
): Promise<Read<ForgeHeadCheck[]>> {
  return attempt('commit statuses', async () => {
    const { items, totalCount } = await list(
      context,
      `/statuses/${encodeURIComponent(headSha)}?sort=highestindex`,
    );
    const checks = new Map<number, ForgeHeadCheck>();
    for (const item of items) {
      const status = record(item);
      const name = optionalString(status.context);
      if (
        !isPositiveInteger(status.id) ||
        name === undefined ||
        typeof status.status !== 'string'
      ) {
        return unreadable('commit status is malformed');
      }
      // The id is the per-commit status index, so a larger id is newer.
      checks.set(status.id, {
        id: String(status.id),
        source: 'status',
        name,
        headSha,
        state: statusState(status.status),
        providerState: status.status,
        startedAt: optionalDate(status.created_at),
        url: optionalString(status.target_url),
      });
    }
    if (totalCount !== undefined && checks.size < totalCount) {
      return unreadable('commit status history is incomplete');
    }
    return readable([...checks.values()]);
  });
}

function requiredChecksFact(
  protection: Read<Protection>,
  statuses: Read<ForgeHeadCheck[]>,
): ForgeFact<ForgeRequiredChecksFact> {
  if (!protection.ok) return unknown(protection.reason);
  const wanted = requirements(protection.value);
  if (!wanted.ok) return unknown(wanted.reason);
  if (!statuses.ok) return unknown(statuses.reason);
  let headChecks = statuses.value;
  if (wanted.value.anyStatus) {
    const latest = new Map<string, ForgeHeadCheck>();
    for (const check of headChecks) {
      const current = latest.get(check.name);
      if (!current || Number(check.id) > Number(current.id)) {
        latest.set(check.name, check);
      }
    }
    // With no named context, a head whose statuses were all skipped is blocked.
    if ([...latest.values()].every((c) => c.providerState === 'skipped')) {
      headChecks = headChecks.map((check) => ({ ...check, state: 'pending' }));
    }
  }
  return known({ required: wanted.value.required, headChecks });
}

function readReviews(
  context: ForgejoReadinessContext,
  number: number,
): Promise<Read<Review[]>> {
  return attempt('reviews', async () => {
    const { items } = await list(context, `/pulls/${number}/reviews`);
    const reviews = new Map<number, Review>();
    for (const item of items) {
      const review = record(item);
      if (
        !isPositiveInteger(review.id) ||
        typeof review.state !== 'string' ||
        !REVIEW_STATES.has(review.state) ||
        typeof review.official !== 'boolean' ||
        typeof review.dismissed !== 'boolean' ||
        typeof review.stale !== 'boolean' ||
        !isCount(review.comments_count)
      ) {
        return unreadable('review is malformed');
      }
      const user = record(review.user).id;
      const team = record(review.team).id;
      reviews.set(review.id, {
        id: review.id,
        state: review.state,
        official: review.official,
        dismissed: review.dismissed,
        stale: review.stale,
        commentsCount: review.comments_count,
        reviewer: isPositiveInteger(user)
          ? `user:${user}`
          : isPositiveInteger(team)
            ? `team:${team}`
            : undefined,
      });
    }
    return readable([...reviews.values()]);
  });
}

/**
 * Applies Forgejo's own merge queries. Its `official` flag is already limited
 * to each reviewer's latest decisive review.
 */
function reviewsFact(
  protection: Read<Protection>,
  reviews: Read<Review[]>,
): ForgeFact<ForgeReviewsFact> {
  if (!protection.ok) return unknown(protection.reason);
  if (!reviews.ok) return unknown(reviews.reason);
  const branch = protection.value;
  const rule =
    branch.protected && branch.rule.ok ? branch.rule.value : undefined;
  const requiredApprovals = branch.protected
    ? Math.max(branch.requiredApprovals, rule?.requiredApprovals ?? 0)
    : 0;
  // An unreadable rule is assumed to ignore stale approvals and to block on
  // pending official review requests.
  const countStale = rule !== undefined && !rule.ignoreStaleApprovals;
  const blockOnRequests =
    branch.protected && (rule?.blockOnOfficialReviewRequests ?? true);

  const official = reviews.value.filter((review) => review.official);
  const rejecting = new Set(
    official
      .filter((r) => r.state === 'REQUEST_CHANGES' && !r.dismissed)
      .map((r) => r.reviewer ?? `review:${r.id}`),
  );
  const approving = new Set(
    official
      .filter(
        (r) =>
          r.state === 'APPROVED' && !r.dismissed && (countStale || !r.stale),
      )
      .flatMap((r) =>
        r.reviewer && !rejecting.has(r.reviewer) ? [r.reviewer] : [],
      ),
  );
  const requested = official.some((r) => r.state === 'REQUEST_REVIEW');
  const approvals = approving.size;
  const changesRequested = rejecting.size;
  const state: ForgeReviewsFact['state'] =
    changesRequested > 0
      ? 'changes_requested'
      : (blockOnRequests && requested) || approvals < requiredApprovals
        ? 'review_required'
        : requiredApprovals > 0
          ? 'approved'
          : 'not_required';
  return known({ state, requiredApprovals, approvals, changesRequested });
}

/**
 * Rebuilds conversations from code comments: one per review, file, and line
 * range. A conversation is resolved only when its first comment has a resolver.
 * Splitting a conversation over-counts, which is the safe direction.
 */
async function reviewThreadsFact(
  context: ForgejoReadinessContext,
  number: number,
  reviews: Read<Review[]>,
): Promise<ForgeFact<ForgeReviewThreadsFact>> {
  if (!reviews.ok) return unknown(reviews.reason);
  const read = await attempt<Conversation[]>('review comments', async () => {
    const first = new Map<string, Conversation>();
    let fetched = 0;
    for (const review of reviews.value) {
      if (review.commentsCount === 0) continue;
      fetched += 1;
      if (fetched > context.maxPages * 10) {
        return unreadable('too many reviews carry comments');
      }
      // This endpoint is not paginated.
      const data = await get(
        context,
        `/pulls/${number}/reviews/${review.id}/comments`,
      );
      if (!Array.isArray(data)) {
        return unreadable('review comments are malformed');
      }
      const ids = new Set<number>();
      for (const item of data) {
        const comment = record(item);
        const created = optionalDate(comment.created_at)?.getTime();
        if (
          !isPositiveInteger(comment.id) ||
          typeof comment.path !== 'string' ||
          !isCount(comment.position) ||
          !isCount(comment.original_position) ||
          created === undefined
        ) {
          return unreadable('review comment is malformed');
        }
        ids.add(comment.id);
        const key = JSON.stringify([
          review.id,
          comment.path,
          comment.position,
          comment.original_position,
          comment.extra_lines_count ?? 0,
          comment.commit_id ?? '',
        ]);
        const current = first.get(key);
        if (
          !current ||
          created < current.created ||
          (created === current.created && comment.id < current.id)
        ) {
          first.set(key, {
            id: comment.id,
            created,
            resolved:
              optionalString(record(comment.resolver).login) !== undefined,
          });
        }
      }
      if (ids.size < review.commentsCount) {
        return unreadable('review comments are incomplete');
      }
    }
    return readable([...first.values()]);
  });
  if (!read.ok) return unknown(read.reason);
  const unresolvedIds = read.value
    .filter((thread) => !thread.resolved)
    .map((thread) => String(thread.id));
  return known({
    total: read.value.length,
    unresolved: unresolvedIds.length,
    unresolvedIds,
  });
}

/** Forgejo refuses to merge while any dependency of the pull request is open. */
function readOpenDependencies(
  context: ForgejoReadinessContext,
  number: number,
): Promise<Read<boolean>> {
  return attempt('dependencies', async () => {
    // 404 is Forgejo's answer when the repository has dependencies disabled.
    const { items } = await list(
      context,
      `/issues/${number}/dependencies`,
      true,
    );
    return readable(items.some((item) => record(item).state !== 'closed'));
  });
}

function mergeabilityFact(
  pull: PullSnapshot,
  protection: Read<Protection>,
  openDependencies: Read<boolean>,
): ForgeFact<ForgeMergeabilityFact> {
  if (!protection.ok) return unknown(protection.reason);
  let rule: ProtectionRule | undefined;
  if (protection.value.protected) {
    if (!protection.value.rule.ok) return unknown(protection.value.rule.reason);
    rule = protection.value.rule.value;
  }
  if (rule?.requireSignedCommits) {
    return unknown('signed-commit requirement cannot be evaluated');
  }
  if (rule && rule.protectedFilePatterns.trim() !== '') {
    return unknown('protected file patterns cannot be evaluated');
  }
  if (pull.archived) return unknown('repository is archived');
  if (!openDependencies.ok) return unknown(openDependencies.reason);
  if (openDependencies.value) {
    return unknown('pull request has open dependencies');
  }
  if (pull.mergeable === undefined) return unknown('mergeable flag is missing');
  // `false` also covers pending conflict checks, so it is never `conflicting`.
  const mergeable = pull.mergeable ? 'mergeable' : 'unknown';
  if (!rule?.blockOnOutdatedBranch) return known({ mergeable });
  const baseSha = pull.pullRequest.baseSha;
  if (!pull.mergeBase || !baseSha) {
    return unknown('cannot tell whether the head is behind the base');
  }
  return known({
    mergeable,
    behind: pull.mergeBase.toLowerCase() !== baseSha.toLowerCase(),
  });
}

/**
 * Reads current facts for one pull request. The pull request is re-read after
 * collecting; a moved head or retargeted base restarts the read once.
 * @throws {ForgeError} For authentication, rate-limit, transport, and provider
 * failures, and when the head keeps moving.
 */
export async function readForgejoPullRequestFacts(
  context: ForgejoReadinessContext,
  number: number,
): Promise<ForgePullRequestFacts> {
  if (!isPositiveInteger(number)) {
    throw new ForgeError(
      'Pull request number must be a positive integer',
      'INVALID_INPUT',
      { provider: 'forgejo' },
    );
  }
  let before = await readPullRequest(context, number);
  for (let round = 0; round < 2; round += 1) {
    const { headSha, baseRef } = before.pullRequest;
    const protection = await readProtection(context, baseRef);
    const statuses = await readHeadStatuses(context, headSha);
    const reviews = await readReviews(context, number);
    const reviewThreads = await reviewThreadsFact(context, number, reviews);
    const dependencies = await readOpenDependencies(context, number);
    const after = await readPullRequest(context, number);
    if (
      after.pullRequest.headSha === headSha &&
      after.pullRequest.baseRef === baseRef
    ) {
      return {
        provider: 'forgejo',
        repository: context.repository,
        pullRequest: after.pullRequest,
        mergeability: mergeabilityFact(after, protection, dependencies),
        requiredChecks: requiredChecksFact(protection, statuses),
        reviewThreads,
        reviews: reviewsFact(protection, reviews),
      };
    }
    before = after;
  }
  throw providerError('Pull request changed while it was being read', true);
}
