/**
 * Pure, deterministic pull-request readiness evaluation.
 *
 * Nothing here reads a clock, performs IO, or depends on input order. Every
 * branch fails closed: unknown, unsupported, contradictory, or malformed
 * information never produces `readyToMerge: true`.
 */
import type {
  ForgeFact,
  ForgeHeadCheck,
  ForgeMergeStateStatus,
  ForgePullRequestFacts,
  ForgePullRequestStatus,
  ForgeRequiredCheck,
  ForgeRequiredChecksFact,
  ForgeRequiredChecksState,
  ForgeReviewsState,
} from './readiness-types.js';

/** Stable reason codes, listed in precedence order. */
export type ForgeReadinessBlockerCode =
  | 'pull_request_merged'
  | 'pull_request_closed'
  | 'head_mismatch'
  | 'missing_head'
  | 'draft'
  | 'conflicting'
  | 'mergeability_unknown'
  | 'behind'
  | 'required_checks_unknown'
  | 'required_checks_failing'
  | 'required_checks_pending'
  | 'review_state_unknown'
  | 'changes_requested'
  | 'review_required'
  | 'review_threads_unknown'
  | 'unresolved_review_threads'
  | 'merge_state_blocked'
  | 'merge_state_unknown';

/** One reason a pull request is not ready to merge. */
export interface ForgeReadinessBlocker {
  code: ForgeReadinessBlockerCode;
  /** Short explanation. Contains identifiers, never payload bodies. */
  detail: string;
}

/** Resolution of one required check against the exact head. */
export interface ForgeResolvedRequiredCheck {
  context: string;
  appId?: string;
  match: 'exact' | 'glob';
  state: 'failure' | 'missing' | 'pending' | 'success';
  /** Newest run of every matching group; the ones that decided `state`. */
  checks: ForgeHeadCheck[];
}

/** Combined resolution of a required-checks fact. */
export interface ForgeRequiredChecksResolution {
  state: ForgeRequiredChecksState;
  checks: ForgeResolvedRequiredCheck[];
  /** Why the state is `unknown`, when it is. */
  reason?: string;
}

/** Result of {@link evaluatePullRequestReadiness}. */
export interface ForgeReadinessEvaluation {
  status: ForgePullRequestStatus;
  /** Every blocker in precedence order; `status.blockerReason` is the first. */
  blockers: ForgeReadinessBlocker[];
  requiredChecks: ForgeResolvedRequiredCheck[];
}

const MERGE_STATES: ReadonlySet<string> = new Set<ForgeMergeStateStatus>([
  'behind',
  'blocked',
  'clean',
  'closed',
  'dirty',
  'draft',
  'has_hooks',
  'merged',
  'unknown',
  'unstable',
]);
const READY_MERGE_STATES: ReadonlySet<string> = new Set([
  'clean',
  'has_hooks',
  'unstable',
]);
const REVIEW_STATES: ReadonlySet<string> = new Set([
  'approved',
  'changes_requested',
  'not_required',
  'review_required',
]);
const CHECK_STATES: ReadonlySet<string> = new Set([
  'failure',
  'pending',
  'success',
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function knownValue<T>(fact: ForgeFact<T> | undefined): T | undefined {
  if (!isObject(fact) || fact.status !== 'known') return undefined;
  return (fact as { value: T }).value;
}

function factReason(fact: unknown): string {
  if (!isObject(fact)) return 'fact missing';
  if (fact.status === 'known') return 'fact malformed';
  const status = typeof fact.status === 'string' ? fact.status : 'invalid';
  return isNonEmptyString(fact.reason) ? `${status}: ${fact.reason}` : status;
}

/** Case-insensitive commit SHA comparison. Empty or non-string never matches. */
export function sameSha(a: unknown, b: unknown): boolean {
  return (
    isNonEmptyString(a) &&
    isNonEmptyString(b) &&
    a.toLowerCase() === b.toLowerCase()
  );
}

/**
 * Linear-time glob match supporting `*` (any run of characters, including
 * `/`) and `?` (one character). Other characters match literally. Uses the
 * greedy-star backtracking algorithm: O(pattern * name) worst case, never
 * exponential.
 */
export function matchForgeCheckGlob(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let starP = -1;
  let starN = 0;
  while (n < name.length) {
    const c = pattern[p];
    if (p < pattern.length && (c === '?' || c === name[n])) {
      p++;
      n++;
    } else if (p < pattern.length && c === '*') {
      starP = p++;
      starN = n;
    } else if (starP !== -1) {
      p = starP + 1;
      n = ++starN;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function isDigits(value: string): boolean {
  return /^[0-9]+$/.test(value);
}

function compareDigits(a: string, b: string): number {
  const x = a.replace(/^0+(?=.)/, '');
  const y = b.replace(/^0+(?=.)/, '');
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

function timeOf(value: unknown): number | undefined {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? undefined : t;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

const SEVERITY: Record<ForgeHeadCheck['state'], number> = {
  success: 0,
  pending: 1,
  failure: 2,
};

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders two runs of the same group oldest-first. The mode is chosen per group
 * (numeric ids only when every id in the group is numeric) so the ordering is
 * total and the newest pick does not depend on input order. A missing start or
 * completion time sorts as newest: a queued or running rerun has none yet, and
 * must not be hidden behind an older completed run. Exact ties prefer the more
 * severe state (fail closed).
 */
function compareRuns(
  a: ForgeHeadCheck,
  b: ForgeHeadCheck,
  numericIds: boolean,
): number {
  if (numericIds) {
    const byId = compareDigits(a.id, b.id);
    if (byId !== 0) return byId;
  } else {
    const byStart = compareNumbers(
      timeOf(a.startedAt) ?? Number.POSITIVE_INFINITY,
      timeOf(b.startedAt) ?? Number.POSITIVE_INFINITY,
    );
    if (byStart !== 0) return byStart;
    const byEnd = compareNumbers(
      timeOf(a.completedAt) ?? Number.POSITIVE_INFINITY,
      timeOf(b.completedAt) ?? Number.POSITIVE_INFINITY,
    );
    if (byEnd !== 0) return byEnd;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  }
  return SEVERITY[a.state] - SEVERITY[b.state];
}

function newestRun(runs: readonly ForgeHeadCheck[]): ForgeHeadCheck {
  const numericIds = runs.every((run) => isDigits(run.id));
  let newest = runs[0] as ForgeHeadCheck;
  for (const run of runs.slice(1)) {
    if (compareRuns(newest, run, numericIds) < 0) newest = run;
  }
  return newest;
}

function isValidHeadCheck(check: unknown): check is ForgeHeadCheck {
  return (
    isObject(check) &&
    typeof check.id === 'string' &&
    (check.source === 'check_run' || check.source === 'status') &&
    typeof check.name === 'string' &&
    typeof check.headSha === 'string' &&
    typeof check.state === 'string' &&
    CHECK_STATES.has(check.state) &&
    (check.appId === undefined || typeof check.appId === 'string') &&
    (check.supersedeKey === undefined || typeof check.supersedeKey === 'string')
  );
}

function isValidRequired(required: unknown): required is ForgeRequiredCheck {
  return (
    isObject(required) &&
    isNonEmptyString(required.context) &&
    (required.appId === undefined || isNonEmptyString(required.appId)) &&
    (required.match === undefined ||
      required.match === 'exact' ||
      required.match === 'glob')
  );
}

function resolveOne(
  required: ForgeRequiredCheck,
  headChecks: readonly ForgeHeadCheck[],
): ForgeResolvedRequiredCheck {
  const match = required.match ?? 'exact';
  const groups = new Map<string, ForgeHeadCheck[]>();
  for (const check of headChecks) {
    if (required.appId !== undefined) {
      if (check.source !== 'check_run' || check.appId !== required.appId) {
        continue;
      }
    }
    const matches =
      match === 'glob'
        ? matchForgeCheckGlob(required.context, check.name)
        : check.name === required.context;
    if (!matches) continue;
    const group = JSON.stringify([
      check.source,
      check.name,
      check.appId ?? null,
      check.supersedeKey ?? null,
    ]);
    const runs = groups.get(group);
    if (runs === undefined) groups.set(group, [check]);
    else runs.push(check);
  }
  const checks = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, runs]) => newestRun(runs));
  let state: ForgeResolvedRequiredCheck['state'] = 'missing';
  if (checks.length > 0) {
    state = checks.some((c) => c.state === 'failure')
      ? 'failure'
      : checks.some((c) => c.state === 'pending')
        ? 'pending'
        : 'success';
  }
  return {
    context: required.context,
    ...(required.appId === undefined ? {} : { appId: required.appId }),
    match,
    state,
    checks,
  };
}

/**
 * Resolves the base branch's required checks against runs on the exact head.
 *
 * Only runs whose `headSha` equals `headSha` count. Runs sharing a source,
 * name, app, and supersede key replace each other (newest wins); distinct
 * groups must all pass. A requirement nothing matches is `missing`, which keeps
 * the combined state `pending`. A non-`known` or malformed fact, or a missing
 * head, resolves to `unknown`.
 */
export function resolveRequiredChecks(
  fact: ForgeFact<ForgeRequiredChecksFact> | undefined,
  headSha: string | undefined,
): ForgeRequiredChecksResolution {
  const value = knownValue(fact);
  if (value === undefined) {
    return { state: 'unknown', checks: [], reason: factReason(fact) };
  }
  if (!Array.isArray(value.required) || !Array.isArray(value.headChecks)) {
    return { state: 'unknown', checks: [], reason: 'fact malformed' };
  }
  if (!isNonEmptyString(headSha)) {
    return { state: 'unknown', checks: [], reason: 'head unknown' };
  }
  const required: ForgeRequiredCheck[] = [];
  const seen = new Set<string>();
  for (const entry of value.required) {
    if (!isValidRequired(entry)) {
      return { state: 'unknown', checks: [], reason: 'requirement malformed' };
    }
    const id = JSON.stringify([
      entry.context,
      entry.appId ?? null,
      entry.match ?? 'exact',
    ]);
    if (!seen.has(id)) {
      seen.add(id);
      required.push(entry);
    }
  }
  if (required.length === 0) return { state: 'none', checks: [] };
  const headChecks: ForgeHeadCheck[] = [];
  for (const check of value.headChecks) {
    // A malformed run might be the failing one; never guess.
    if (!isValidHeadCheck(check)) {
      return { state: 'unknown', checks: [], reason: 'head check malformed' };
    }
    if (sameSha(check.headSha, headSha)) headChecks.push(check);
  }
  const checks = required
    .map((entry) => resolveOne(entry, headChecks))
    .sort((a, b) => {
      const ka = JSON.stringify([a.context, a.appId ?? null, a.match]);
      const kb = JSON.stringify([b.context, b.appId ?? null, b.match]);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  const state: ForgeRequiredChecksState = checks.some(
    (c) => c.state === 'failure',
  )
    ? 'failure'
    : checks.some((c) => c.state === 'pending' || c.state === 'missing')
      ? 'pending'
      : 'success';
  return { state, checks };
}

function describeChecks(
  checks: readonly ForgeResolvedRequiredCheck[],
  states: readonly ForgeResolvedRequiredCheck['state'][],
): string {
  const names = checks
    .filter((c) => states.includes(c.state))
    .map((c) => c.context);
  const shown = names.slice(0, 5).join(', ');
  return names.length > 5 ? `${shown} (+${names.length - 5} more)` : shown;
}

/**
 * Evaluates provider facts into the flat readiness answer.
 *
 * When `options.headSha` is given and differs from the facts' head, the result
 * carries no positive facts about the other head: every state is `unknown` and
 * the first blocker is `head_mismatch` (after closed/merged).
 */
export function evaluatePullRequestReadiness(
  facts: ForgePullRequestFacts,
  options: { headSha?: string } = {},
): ForgeReadinessEvaluation {
  const blockers: ForgeReadinessBlocker[] = [];
  const add = (code: ForgeReadinessBlockerCode, detail: string) => {
    if (!blockers.some((b) => b.code === code)) blockers.push({ code, detail });
  };
  const pr = isObject(facts?.pullRequest) ? facts.pullRequest : undefined;
  const merged = pr?.merged === true;
  const closed = !merged && pr?.state !== 'open';
  if (merged) add('pull_request_merged', 'pull request is merged');
  else if (closed) {
    add(
      'pull_request_closed',
      pr?.state === 'closed'
        ? 'pull request is closed'
        : 'pull request state unknown',
    );
  }
  const head = isNonEmptyString(pr?.headSha) ? pr.headSha : undefined;

  if (options.headSha !== undefined && !sameSha(options.headSha, head)) {
    add(
      'head_mismatch',
      head === undefined
        ? `requested head ${options.headSha} but head is unknown`
        : `requested head ${options.headSha} but head is ${head}`,
    );
    return finish(
      {
        mergeable: 'unknown',
        mergeStateStatus: 'unknown',
        requiredChecksState: 'unknown',
        unresolvedReviewThreads: null,
        reviewsState: 'unknown',
      },
      blockers,
      [],
    );
  }
  if (head === undefined) add('missing_head', 'pull request head is unknown');

  // Provider merge state, when it reports a recognizable one.
  const mergeability = knownValue(facts?.mergeability);
  const mergeabilityValid =
    mergeability !== undefined &&
    isObject(mergeability) &&
    (mergeability.mergeable === 'mergeable' ||
      mergeability.mergeable === 'conflicting' ||
      mergeability.mergeable === 'unknown');
  const mergeable = mergeabilityValid ? mergeability.mergeable : 'unknown';
  const providerState: ForgeMergeStateStatus | undefined =
    mergeabilityValid && mergeability.mergeStateStatus !== undefined
      ? MERGE_STATES.has(mergeability.mergeStateStatus)
        ? mergeability.mergeStateStatus
        : 'unknown'
      : undefined;
  const behind =
    (mergeabilityValid && mergeability.behind === true) ||
    providerState === 'behind';

  if (pr?.draft !== false || providerState === 'draft') {
    add(
      'draft',
      pr?.draft === true || providerState === 'draft'
        ? 'pull request is a draft'
        : 'draft state unknown',
    );
  }
  if (mergeable === 'conflicting' || providerState === 'dirty') {
    add('conflicting', 'head conflicts with base');
  }
  if (!mergeabilityValid) {
    add('mergeability_unknown', factReason(facts?.mergeability));
  } else if (mergeable === 'unknown') {
    add('mergeability_unknown', 'provider has not computed mergeability');
  }
  if (behind) add('behind', 'head is behind base');

  const resolution = resolveRequiredChecks(facts?.requiredChecks, head);
  if (resolution.state === 'unknown') {
    add('required_checks_unknown', resolution.reason ?? 'unknown');
  } else if (resolution.state === 'failure') {
    add(
      'required_checks_failing',
      describeChecks(resolution.checks, ['failure']),
    );
  } else if (resolution.state === 'pending') {
    add(
      'required_checks_pending',
      describeChecks(resolution.checks, ['pending', 'missing']),
    );
  }

  const reviews = knownValue(facts?.reviews);
  let reviewsState: ForgeReviewsState = 'unknown';
  if (
    reviews !== undefined &&
    isObject(reviews) &&
    typeof reviews.state === 'string' &&
    REVIEW_STATES.has(reviews.state) &&
    isCount(reviews.approvals) &&
    isCount(reviews.changesRequested) &&
    (reviews.requiredApprovals === undefined ||
      isCount(reviews.requiredApprovals))
  ) {
    reviewsState = reviews.state;
    if (reviews.changesRequested > 0) reviewsState = 'changes_requested';
    else if (
      (reviewsState === 'approved' || reviewsState === 'not_required') &&
      reviews.requiredApprovals !== undefined &&
      reviews.approvals < reviews.requiredApprovals
    ) {
      reviewsState = 'review_required';
    }
  }
  if (reviewsState === 'unknown') {
    add('review_state_unknown', factReason(facts?.reviews));
  } else if (reviewsState === 'changes_requested') {
    add('changes_requested', 'changes were requested');
  } else if (reviewsState === 'review_required') {
    add('review_required', 'required approvals are missing');
  }

  const threads = knownValue(facts?.reviewThreads);
  let unresolved: number | null = null;
  if (
    threads !== undefined &&
    isObject(threads) &&
    isCount(threads.unresolved) &&
    isCount(threads.total) &&
    Array.isArray(threads.unresolvedIds)
  ) {
    // Over-count rather than under-count when the provider disagrees with itself.
    unresolved = Math.max(threads.unresolved, threads.unresolvedIds.length);
  }
  if (unresolved === null) {
    add('review_threads_unknown', factReason(facts?.reviewThreads));
  } else if (unresolved > 0) {
    add('unresolved_review_threads', `${unresolved} unresolved`);
  }

  let mergeStateStatus: ForgeMergeStateStatus;
  if (merged) mergeStateStatus = 'merged';
  else if (closed) mergeStateStatus = 'closed';
  else if (providerState !== undefined) mergeStateStatus = providerState;
  else if (blockers.some((b) => b.code === 'draft')) mergeStateStatus = 'draft';
  else if (mergeable === 'conflicting') mergeStateStatus = 'dirty';
  else if (mergeable === 'unknown') mergeStateStatus = 'unknown';
  else if (behind) mergeStateStatus = 'behind';
  else if (blockers.length > 0) mergeStateStatus = 'blocked';
  else mergeStateStatus = 'clean';

  if (!READY_MERGE_STATES.has(mergeStateStatus) && blockers.length === 0) {
    if (mergeStateStatus === 'blocked') {
      add('merge_state_blocked', 'provider reports merging is blocked');
    } else {
      add('merge_state_unknown', `provider merge state ${mergeStateStatus}`);
    }
  }

  return finish(
    {
      mergeable,
      mergeStateStatus,
      requiredChecksState: resolution.state,
      unresolvedReviewThreads: unresolved,
      reviewsState,
    },
    blockers,
    resolution.checks,
  );
}

function finish(
  partial: Omit<ForgePullRequestStatus, 'readyToMerge' | 'blockerReason'>,
  blockers: ForgeReadinessBlocker[],
  requiredChecks: ForgeResolvedRequiredCheck[],
): ForgeReadinessEvaluation {
  const first = blockers[0];
  const status: ForgePullRequestStatus =
    first === undefined
      ? { ...partial, readyToMerge: true }
      : {
          ...partial,
          readyToMerge: false,
          blockerReason: `${first.code}: ${first.detail}`,
        };
  return { status, blockers, requiredChecks };
}
