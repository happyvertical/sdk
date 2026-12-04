import { ForgeError } from '../forge/errors.js';
import type {
  ForgeFact,
  ForgeHeadCheck,
  ForgeMergeability,
  ForgeMergeabilityFact,
  ForgeMergeStateStatus,
  ForgePullRequestFacts,
  ForgeRequiredCheck,
  ForgeRequiredChecksFact,
  ForgeReviewsFact,
  ForgeReviewThreadsFact,
} from '../forge/readiness-types.js';
import type {
  ForgeCapabilities,
  ForgeRateLimit,
  ForgeResponse,
  ForgeTransport,
  ForgeTransportRequest,
} from '../forge/types.js';

/** Forge capabilities offered by the GitHub provider. */
export const GITHUB_FORGE_CAPABILITIES: ForgeCapabilities = Object.freeze({
  check_runs: 'supported',
  commit_statuses: 'supported',
  deployments: 'supported',
  merge_queue: 'supported',
  mergeability: 'supported',
  required_checks: 'supported',
  review_decision: 'supported',
  review_threads: 'supported',
  workflow_runs: 'supported',
});

/** Coordinates of one authoritative GitHub pull-request facts read. */
export interface GitHubPullRequestFactsRequest {
  transport: ForgeTransport;
  owner: string;
  repo: string;
  number: number;
  /** GraphQL endpoint. Defaults to `/graphql`, relative to the transport. */
  graphqlUrl?: string;
  signal?: AbortSignal;
}

/** Upper bound on GraphQL pages (100 items each) read for one connection. */
const MAX_CONNECTION_PAGES = 30;
/** Upper bound on branch-rule REST pages (100 rules each). */
const MAX_RULE_PAGES = 10;
/** Reads restarted this many times when the pull request changes mid-read. */
const MAX_READ_ATTEMPTS = 2;
/** GitHub asks clients to wait at least this long after a secondary limit. */
const SECONDARY_LIMIT_BACKOFF_MS = 60_000;

const STATE_FIELDS = `
  number headRefOid headRefName baseRefName baseRefOid
  state merged isDraft url mergeable mergeStateStatus reviewDecision`;

const REVIEW_FIELDS = `totalCount pageInfo { hasNextPage endCursor } nodes { id state }`;
const THREAD_FIELDS = `totalCount pageInfo { hasNextPage endCursor } nodes { id isResolved }`;

const CORE_QUERY = `query ForgePullRequestCore($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {${STATE_FIELDS}
      latestOpinionatedReviews(first: 100, writersOnly: true) { ${REVIEW_FIELDS} }
      reviewThreads(first: 100) { ${THREAD_FIELDS} }
    }
  }
}`;

const REVIEWS_QUERY = `query ForgePullRequestReviews($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {${STATE_FIELDS}
      latestOpinionatedReviews(first: 100, after: $after, writersOnly: true) { ${REVIEW_FIELDS} }
    }
  }
}`;

const THREADS_QUERY = `query ForgePullRequestThreads($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {${STATE_FIELDS}
      reviewThreads(first: 100, after: $after) { ${THREAD_FIELDS} }
    }
  }
}`;

const CHECKS_QUERY = `query ForgePullRequestChecks($owner: String!, $name: String!, $number: Int!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {${STATE_FIELDS}
      reviewThreads(first: 1) { totalCount }
    }
    object(oid: $oid) {
      __typename
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                id databaseId name status conclusion startedAt completedAt detailsUrl
                isRequired(pullRequestNumber: $number)
                checkSuite {
                  databaseId
                  app { databaseId }
                  workflowRun { event workflow { databaseId } }
                }
              }
              ... on StatusContext {
                id context state createdAt targetUrl
                isRequired(pullRequestNumber: $number)
              }
            }
          }
        }
      }
    }
  }
}`;

type Json = Record<string, unknown>;

interface PullRequestState {
  headSha: string;
  headRef?: string;
  baseRef: string;
  baseSha?: string;
  state: 'CLOSED' | 'MERGED' | 'OPEN';
  merged: boolean;
  draft: boolean;
  url?: string;
  mergeable: unknown;
  mergeStateStatus: unknown;
  reviewDecision: unknown;
}

/** The pull request changed between two requests of one read. */
const MOVED = Symbol('pull-request-moved');

type Page = typeof MOVED | { connection: unknown } | { unavailable: string };

interface BranchRequirements {
  checks: ForgeFact<readonly ForgeRequiredCheck[]>;
  /** Highest approval count demanded by rulesets. */
  requiredApprovals: ForgeFact<number>;
}

function record(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function date(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function known<T>(value: T): ForgeFact<T> {
  return { status: 'known', value };
}

function unknown(reason: string): { status: 'unknown'; reason: string } {
  return { status: 'unknown', reason };
}

function malformed(
  detail: string,
  response?: ForgeResponse<unknown>,
): ForgeError {
  return new ForgeError(
    `GitHub returned a malformed pull-request response: ${detail}`,
    'PROVIDER_ERROR',
    {
      provider: 'github',
      status: response?.metadata.status,
      requestId: response?.metadata.requestId,
      rateLimit: response?.metadata.rateLimit,
    },
  );
}

function secondaryBackoff(rateLimit?: ForgeRateLimit): ForgeRateLimit {
  if (rateLimit?.retryAfterMs !== undefined || rateLimit?.remaining === 0) {
    return rateLimit;
  }
  // The primary quota is not exhausted, so its reset time does not apply.
  return {
    ...rateLimit,
    resetAt: undefined,
    retryAfterMs: SECONDARY_LIMIT_BACKOFF_MS,
  };
}

/**
 * Sends one request, reclassifying rate limits that arrive as a bare 403 so
 * they are never mistaken for a permission failure.
 */
async function send<T>(
  transport: ForgeTransport,
  request: ForgeTransportRequest,
): Promise<ForgeResponse<T>> {
  try {
    return await transport.request<T>(request);
  } catch (error) {
    if (
      error instanceof ForgeError &&
      error.code === 'PROVIDER_ERROR' &&
      (error.status === 429 ||
        (error.status === 403 &&
          /rate limit|abuse detection/i.test(error.message)))
    ) {
      throw new ForgeError(error.message, 'RATE_LIMITED', {
        cause: error,
        provider: 'github',
        status: error.status,
        requestId: error.requestId,
        rateLimit: secondaryBackoff(error.rateLimit),
        retryable: true,
      });
    }
    throw error;
  }
}

function graphqlError(
  errors: readonly unknown[],
  response: ForgeResponse<unknown>,
): ForgeError {
  const entries = errors.map((entry) => record(entry) ?? {});
  const types = entries.map((entry) => text(entry.type) ?? 'UNSPECIFIED');
  const messages = entries.map((entry) => text(entry.message) ?? '');
  const { status, requestId, rateLimit } = response.metadata;
  const options = {
    provider: 'github' as const,
    status,
    requestId,
    rateLimit,
    details: { types },
  };
  if (
    types.some((type) => type === 'RATE_LIMITED' || type === 'RATE_LIMIT') ||
    messages.some((message) => /rate limit|abuse detection/i.test(message)) ||
    rateLimit?.remaining === 0 ||
    rateLimit?.retryAfterMs !== undefined
  ) {
    return new ForgeError('GitHub GraphQL rate limit', 'RATE_LIMITED', {
      ...options,
      rateLimit: secondaryBackoff(rateLimit),
      retryable: true,
    });
  }
  const missing = entries.every((entry) => {
    const path = Array.isArray(entry.path) ? entry.path.join('.') : '';
    return (
      entry.type === 'NOT_FOUND' &&
      (path === 'repository' || path === 'repository.pullRequest')
    );
  });
  const message = `GitHub GraphQL error: ${messages[0] || types[0]}`;
  if (missing) return new ForgeError(message, 'NOT_FOUND', options);
  return new ForgeError(message, 'PROVIDER_ERROR', {
    ...options,
    retryable: !types.some(
      (type) => type === 'FORBIDDEN' || type === 'INSUFFICIENT_SCOPES',
    ),
  });
}

async function graphql(
  request: GitHubPullRequestFactsRequest,
  query: string,
  variables: Json,
): Promise<{ repository: Json; pullRequest: Json }> {
  const response = await send<unknown>(request.transport, {
    method: 'POST',
    path: request.graphqlUrl ?? '/graphql',
    body: {
      query,
      variables: {
        owner: request.owner,
        name: request.repo,
        number: request.number,
        ...variables,
      },
    },
    signal: request.signal,
  });
  const body = record(response.data);
  if (!body) throw malformed('GraphQL body', response);
  if (body.errors !== undefined && body.errors !== null) {
    if (!Array.isArray(body.errors)) throw malformed('errors', response);
    // Partial data is never used: any error invalidates the whole response.
    if (body.errors.length > 0) throw graphqlError(body.errors, response);
  }
  const data = record(body.data);
  if (!data) throw malformed('data', response);
  const repository = record(data.repository);
  const pullRequest = record(repository?.pullRequest);
  if (!repository || !pullRequest) {
    if (data.repository === null || repository?.pullRequest === null) {
      throw new ForgeError('GitHub pull request was not found', 'NOT_FOUND', {
        provider: 'github',
        status: response.metadata.status,
        requestId: response.metadata.requestId,
      });
    }
    throw malformed('data.repository.pullRequest', response);
  }
  return { repository, pullRequest };
}

function pullRequestState(data: Json, number: number): PullRequestState {
  const headSha = text(data.headRefOid);
  const baseRef = text(data.baseRefName);
  const { state, merged, isDraft } = data;
  if (data.number !== number) throw malformed('pullRequest.number');
  if (!headSha) throw malformed('pullRequest.headRefOid');
  if (!baseRef) throw malformed('pullRequest.baseRefName');
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') {
    throw malformed('pullRequest.state');
  }
  if (typeof merged !== 'boolean') throw malformed('pullRequest.merged');
  if (typeof isDraft !== 'boolean') throw malformed('pullRequest.isDraft');
  return {
    headSha,
    headRef: text(data.headRefName),
    baseRef,
    baseSha: text(data.baseRefOid),
    state,
    merged,
    draft: isDraft,
    url: text(data.url),
    mergeable: data.mergeable,
    mergeStateStatus: data.mergeStateStatus,
    reviewDecision: data.reviewDecision,
  };
}

/** Whether facts gathered under `before` still describe `after`. */
function samePullRequest(
  before: PullRequestState,
  after: PullRequestState,
): boolean {
  return (
    before.headSha === after.headSha &&
    before.baseRef === after.baseRef &&
    before.state === after.state &&
    before.merged === after.merged &&
    before.draft === after.draft &&
    before.reviewDecision === after.reviewDecision
  );
}

/**
 * Collects every node of one connection. Anything that could hide a node
 * (malformed page, stuck cursor, short count, page cap) yields `unknown`.
 */
async function drain(
  label: string,
  fetchPage: (after: string | undefined) => Promise<Page>,
  first?: Page,
): Promise<ForgeFact<readonly Json[]> | typeof MOVED> {
  const nodes = new Map<string, Json>();
  const cursors = new Set<string>();
  let page = first ?? (await fetchPage(undefined));
  for (let count = 1; ; count += 1) {
    if (page === MOVED) return MOVED;
    if ('unavailable' in page) return unknown(page.unavailable);
    const connection = record(page.connection);
    const pageInfo = record(connection?.pageInfo);
    const total = connection?.totalCount;
    if (
      !connection ||
      !Array.isArray(connection.nodes) ||
      typeof pageInfo?.hasNextPage !== 'boolean' ||
      typeof total !== 'number'
    ) {
      return unknown(`GitHub ${label} page is malformed`);
    }
    for (const entry of connection.nodes) {
      const node = record(entry);
      const id = text(node?.id);
      if (!node || !id) return unknown(`GitHub ${label} node is unreadable`);
      nodes.set(id, node);
    }
    if (!pageInfo.hasNextPage) {
      return nodes.size < total
        ? unknown(`GitHub ${label} list is incomplete`)
        : known([...nodes.values()]);
    }
    const cursor = text(pageInfo.endCursor);
    if (!cursor || cursors.has(cursor)) {
      return unknown(`GitHub ${label} pagination did not advance`);
    }
    if (count >= MAX_CONNECTION_PAGES) {
      return unknown(`GitHub ${label} list exceeds the page limit`);
    }
    cursors.add(cursor);
    page = await fetchPage(cursor);
  }
}

/** Reads a REST resource, mapping a denied or missing one to `unknown`. */
async function readable<T>(
  label: string,
  read: () => Promise<ForgeFact<T>>,
): Promise<ForgeFact<T>> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof ForgeError &&
      (error.code === 'PROVIDER_ERROR' || error.code === 'NOT_FOUND') &&
      (error.status === 403 || error.status === 404)
    ) {
      return unknown(`GitHub ${label} could not be read (${error.status})`);
    }
    throw error;
  }
}

function requiredCheck(
  context: unknown,
  appId: unknown,
): ForgeRequiredCheck | undefined {
  const name = text(context);
  if (!name) return undefined;
  if (appId === undefined || appId === null || appId === -1) {
    return { context: name };
  }
  return typeof appId === 'number' && Number.isSafeInteger(appId) && appId > 0
    ? { context: name, appId: String(appId) }
    : undefined;
}

/** Classic branch protection as summarized on the branch resource. */
function classicRequirements(
  data: unknown,
  branch: string,
): ForgeFact<readonly ForgeRequiredCheck[]> {
  const body = record(data);
  if (body?.name !== branch || typeof body.protected !== 'boolean') {
    return unknown('GitHub branch response is malformed');
  }
  const protection = record(body.protection);
  if (!protection) {
    return body.protected
      ? unknown('GitHub did not disclose protection for a protected branch')
      : known([]);
  }
  const summary = record(protection.required_status_checks);
  if (!summary) {
    return protection.enabled === false || !body.protected
      ? known([])
      : unknown('GitHub did not disclose required status checks');
  }
  const { checks, contexts } = summary;
  if (
    (checks === undefined && contexts === undefined) ||
    (checks !== undefined && !Array.isArray(checks)) ||
    (contexts !== undefined && !Array.isArray(contexts))
  ) {
    return unknown('GitHub required status checks are malformed');
  }
  const required: ForgeRequiredCheck[] = [];
  for (const entry of (checks ?? []) as unknown[]) {
    const item = record(entry);
    const check = requiredCheck(item?.context, item?.app_id);
    if (!check) return unknown('GitHub required check entry is malformed');
    required.push(check);
  }
  const listed = new Set(required.map((check) => check.context));
  for (const context of (contexts ?? []) as unknown[]) {
    const check = requiredCheck(context, undefined);
    if (!check) return unknown('GitHub required context is malformed');
    if (!listed.has(check.context)) required.push(check);
  }
  return known(required);
}

function rulesetRequirements(rules: readonly unknown[]): BranchRequirements {
  const required: ForgeRequiredCheck[] = [];
  let approvals = 0;
  let checksProblem: string | undefined;
  let approvalsProblem: string | undefined;
  for (const entry of rules) {
    const rule = record(entry);
    const parameters = record(rule?.parameters);
    if (!rule || !text(rule.type)) {
      checksProblem = approvalsProblem = 'GitHub branch rule is malformed';
    } else if (rule.type === 'required_status_checks') {
      const list = parameters?.required_status_checks;
      if (!Array.isArray(list)) {
        checksProblem = 'GitHub required status check rule is malformed';
        continue;
      }
      for (const value of list) {
        const item = record(value);
        const check = requiredCheck(item?.context, item?.integration_id);
        if (check) required.push(check);
        else checksProblem = 'GitHub required status check rule is malformed';
      }
    } else if (rule.type === 'pull_request') {
      const count = parameters?.required_approving_review_count;
      if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
        approvals = Math.max(approvals, count);
      } else {
        approvalsProblem = 'GitHub pull request rule is malformed';
      }
    } else if (rule.type === 'workflows') {
      checksProblem =
        'GitHub ruleset requires workflows whose checks cannot be enumerated';
    }
  }
  return {
    checks: checksProblem ? unknown(checksProblem) : known(required),
    requiredApprovals: approvalsProblem
      ? unknown(approvalsProblem)
      : known(approvals),
  };
}

async function branchRequirements(
  request: GitHubPullRequestFactsRequest,
  branch: string,
): Promise<BranchRequirements> {
  const repository = `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}`;
  const encoded = encodeURIComponent(branch);
  const get = (path: string) =>
    send<unknown>(request.transport, {
      method: 'GET',
      path: `${repository}${path}`,
      signal: request.signal,
    });
  const [classic, rules] = await Promise.all([
    readable('branch protection', async () =>
      classicRequirements((await get(`/branches/${encoded}`)).data, branch),
    ),
    readable<readonly unknown[]>('branch rules', async () => {
      const collected: unknown[] = [];
      for (let page = 1; page <= MAX_RULE_PAGES; page += 1) {
        const { data } = await get(
          `/rules/branches/${encoded}?per_page=100&page=${page}`,
        );
        if (!Array.isArray(data)) {
          return unknown('GitHub branch rules response is malformed');
        }
        collected.push(...data);
        if (data.length < 100) return known(collected);
      }
      return unknown('GitHub branch rules exceed the page limit');
    }),
  ]);
  const ruleset: BranchRequirements =
    rules.status === 'known'
      ? rulesetRequirements(rules.value)
      : { checks: rules, requiredApprovals: rules };
  let checks: BranchRequirements['checks'];
  if (classic.status !== 'known') checks = classic;
  else if (ruleset.checks.status !== 'known') checks = ruleset.checks;
  else checks = known([...classic.value, ...ruleset.checks.value]);
  return { checks, requiredApprovals: ruleset.requiredApprovals };
}

interface ParsedContext {
  check: ForgeHeadCheck;
  required: boolean;
  suiteId?: string;
}

function parseContext(node: Json, headSha: string): ParsedContext | undefined {
  if (typeof node.isRequired !== 'boolean') return undefined;
  const required = node.isRequired;
  if (node.__typename === 'StatusContext') {
    const name = text(node.context);
    const value = text(node.state);
    if (!name || !value) return undefined;
    return {
      required,
      check: {
        id: String(node.id),
        source: 'status',
        name,
        headSha,
        state:
          value === 'SUCCESS'
            ? 'success'
            : value === 'FAILURE' || value === 'ERROR'
              ? 'failure'
              : 'pending',
        providerState: value.toLowerCase(),
        startedAt: date(node.createdAt),
        url: text(node.targetUrl),
      },
    };
  }
  if (node.__typename !== 'CheckRun') return undefined;
  const name = text(node.name);
  const status = text(node.status);
  const suite = record(node.checkSuite);
  if (!name || !status || !suite) return undefined;
  const conclusion = text(node.conclusion);
  let state: ForgeHeadCheck['state'] = 'pending';
  if (status === 'COMPLETED') {
    switch (conclusion) {
      case 'SUCCESS':
      case 'NEUTRAL':
      case 'SKIPPED':
        state = 'success';
        break;
      case 'ACTION_REQUIRED':
      case 'CANCELLED':
      case 'FAILURE':
      case 'STALE':
      case 'STARTUP_FAILURE':
      case 'TIMED_OUT':
        state = 'failure';
        break;
    }
  }
  const app = record(suite.app)?.databaseId;
  // Only workflow runs declare which later run replaces them. Other suites are
  // left unkeyed so the newest run per app and name wins.
  const run = record(suite.workflowRun);
  let supersedeKey: string | undefined;
  if (run) {
    const workflow = record(run.workflow)?.databaseId;
    const event = text(run.event);
    if (typeof workflow !== 'number' || !event) return undefined;
    supersedeKey = `${workflow}:${event}`;
  }
  return {
    required,
    suiteId:
      suite.databaseId === undefined || suite.databaseId === null
        ? undefined
        : String(suite.databaseId),
    check: {
      id: String(node.databaseId ?? node.id),
      source: 'check_run',
      name,
      headSha,
      state,
      providerState: (conclusion ?? status).toLowerCase(),
      appId: typeof app === 'number' ? String(app) : undefined,
      supersedeKey,
      startedAt: date(node.startedAt),
      completedAt: date(node.completedAt),
      url: text(node.detailsUrl),
    },
  };
}

/**
 * GitHub's rollup already collapses re-run attempts within a check suite, so
 * same-named runs listed together in one workflow suite are distinct jobs.
 * Give each its own supersede slot so one cannot hide another's failure.
 */
function separateSameNamedJobs(contexts: readonly ParsedContext[]): void {
  const slots = new Map<string, number>();
  const ordered = [...contexts].sort((left, right) =>
    left.check.id.localeCompare(right.check.id, 'en', { numeric: true }),
  );
  for (const { check, suiteId } of ordered) {
    if (!check.supersedeKey || !suiteId) continue;
    const key = JSON.stringify([suiteId, check.appId, check.name]);
    const slot = (slots.get(key) ?? 0) + 1;
    slots.set(key, slot);
    if (slot > 1) check.supersedeKey = `${check.supersedeKey}#${slot}`;
  }
}

function requiredChecksFact(
  configured: BranchRequirements['checks'],
  rollup: ForgeFact<readonly Json[]>,
  headSha: string,
): ForgeFact<ForgeRequiredChecksFact> {
  if (configured.status !== 'known') return configured;
  if (rollup.status !== 'known') return rollup;
  const contexts: ParsedContext[] = [];
  for (const node of rollup.value) {
    const parsed = parseContext(node, headSha);
    if (!parsed) return unknown('GitHub check context is unreadable');
    contexts.push(parsed);
  }
  separateSameNamedJobs(contexts);
  const required = new Map<string, ForgeRequiredCheck>();
  for (const check of configured.value) {
    required.set(JSON.stringify([check.context, check.appId ?? null]), check);
  }
  const listed = new Set(configured.value.map((check) => check.context));
  for (const { check, required: isRequired } of contexts) {
    if (isRequired && !listed.has(check.name)) {
      listed.add(check.name);
      required.set(JSON.stringify([check.name, null]), { context: check.name });
    }
  }
  return known({
    required: [...required.values()],
    headChecks: contexts.map((context) => context.check),
  });
}

function mergeabilityFact(
  state: PullRequestState,
): ForgeFact<ForgeMergeabilityFact> {
  const mergeable: ForgeMergeability =
    state.mergeable === 'MERGEABLE'
      ? 'mergeable'
      : state.mergeable === 'CONFLICTING'
        ? 'conflicting'
        : 'unknown';
  const statuses: Record<string, ForgeMergeStateStatus> = {
    BEHIND: 'behind',
    BLOCKED: 'blocked',
    CLEAN: 'clean',
    DIRTY: 'dirty',
    DRAFT: 'draft',
    HAS_HOOKS: 'has_hooks',
    UNKNOWN: 'unknown',
    UNSTABLE: 'unstable',
  };
  const raw = String(state.mergeStateStatus);
  const mergeStateStatus = Object.hasOwn(statuses, raw)
    ? statuses[raw]
    : 'unknown';
  return known({
    mergeable,
    mergeStateStatus,
    ...(mergeStateStatus === 'behind' ? { behind: true } : {}),
  });
}

function reviewThreadsFact(
  threads: ForgeFact<readonly Json[]>,
): ForgeFact<ForgeReviewThreadsFact> {
  if (threads.status !== 'known') return threads;
  const unresolvedIds: string[] = [];
  for (const thread of threads.value) {
    if (typeof thread.isResolved !== 'boolean') {
      return unknown('GitHub review thread resolution is unreadable');
    }
    if (!thread.isResolved) unresolvedIds.push(String(thread.id));
  }
  return known({
    total: threads.value.length,
    unresolved: unresolvedIds.length,
    unresolvedIds,
  });
}

function reviewsFact(
  decision: unknown,
  reviews: ForgeFact<readonly Json[]>,
  requirement: ForgeFact<number>,
): ForgeFact<ForgeReviewsFact> {
  if (reviews.status !== 'known') return reviews;
  let approvals = 0;
  let changesRequested = 0;
  for (const review of reviews.value) {
    if (review.state === 'APPROVED') approvals += 1;
    else if (review.state === 'CHANGES_REQUESTED') changesRequested += 1;
    else if (
      review.state !== 'COMMENTED' &&
      review.state !== 'DISMISSED' &&
      review.state !== 'PENDING'
    ) {
      return unknown('GitHub review state is unrecognized');
    }
  }
  const requiredApprovals =
    requirement.status === 'known' && requirement.value > 0
      ? requirement.value
      : undefined;
  let state: ForgeReviewsFact['state'];
  if (decision === 'APPROVED') state = 'approved';
  else if (decision === 'CHANGES_REQUESTED') state = 'changes_requested';
  else if (decision === 'REVIEW_REQUIRED') state = 'review_required';
  else if (decision !== null) {
    return unknown('GitHub review decision is unrecognized');
  } else if (changesRequested > 0) state = 'changes_requested';
  else if (requirement.status !== 'known') return requirement;
  else if (approvals < requirement.value) state = 'review_required';
  else state = 'not_required';
  return known({
    state,
    ...(requiredApprovals === undefined ? {} : { requiredApprovals }),
    approvals,
    changesRequested,
  });
}

async function readOnce(
  request: GitHubPullRequestFactsRequest,
): Promise<ForgePullRequestFacts | typeof MOVED> {
  const core = await graphql(request, CORE_QUERY, {});
  const initial = pullRequestState(core.pullRequest, request.number);
  let latest = initial;

  const connectionPages =
    (query: string, field: string) =>
    async (after: string | undefined): Promise<Page> => {
      const next = await graphql(request, query, { after });
      const state = pullRequestState(next.pullRequest, request.number);
      if (!samePullRequest(initial, state)) return MOVED;
      return { connection: next.pullRequest[field] };
    };

  const reviews = await drain(
    'review',
    connectionPages(REVIEWS_QUERY, 'latestOpinionatedReviews'),
    { connection: core.pullRequest.latestOpinionatedReviews },
  );
  if (reviews === MOVED) return MOVED;
  const threads = await drain(
    'review thread',
    connectionPages(THREADS_QUERY, 'reviewThreads'),
    { connection: core.pullRequest.reviewThreads },
  );
  if (threads === MOVED) return MOVED;

  const requirements = await branchRequirements(request, initial.baseRef);

  // Checks are read last: each page re-reads the pull request, so even a
  // single page confirms nothing moved while the facts above were gathered.
  const rollup = await drain('check', async (after): Promise<Page> => {
    const next = await graphql(request, CHECKS_QUERY, {
      oid: initial.headSha,
      after: after ?? null,
    });
    const state = pullRequestState(next.pullRequest, request.number);
    const threadCount = record(next.pullRequest.reviewThreads)?.totalCount;
    if (
      !samePullRequest(initial, state) ||
      (threads.status === 'known' &&
        typeof threadCount === 'number' &&
        threadCount > threads.value.length)
    ) {
      return MOVED;
    }
    latest = state;
    if (typeof threadCount !== 'number') {
      throw malformed('pullRequest.reviewThreads.totalCount');
    }
    const commit = record(next.repository.object);
    if (commit?.__typename !== 'Commit' || commit.oid !== initial.headSha) {
      return { unavailable: 'GitHub head commit could not be read' };
    }
    // A null rollup means the commit has no checks, but only on a first page.
    if (commit.statusCheckRollup === null && after === undefined) {
      return {
        connection: {
          totalCount: 0,
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
      };
    }
    return { connection: record(commit.statusCheckRollup)?.contexts };
  });
  if (rollup === MOVED) return MOVED;

  return {
    provider: 'github',
    repository: `${request.owner}/${request.repo}`,
    pullRequest: {
      number: request.number,
      state: latest.state === 'OPEN' ? 'open' : 'closed',
      merged: latest.merged || latest.state === 'MERGED',
      draft: latest.draft,
      headSha: latest.headSha,
      headRef: latest.headRef,
      baseSha: latest.baseSha,
      baseRef: latest.baseRef,
      url: latest.url,
    },
    mergeability: mergeabilityFact(latest),
    requiredChecks: requiredChecksFact(
      requirements.checks,
      rollup,
      latest.headSha,
    ),
    reviewThreads: reviewThreadsFact(threads),
    reviews: reviewsFact(
      latest.reviewDecision,
      reviews,
      requirements.requiredApprovals,
    ),
  };
}

/**
 * Reads authoritative readiness facts for one GitHub pull request. Facts that
 * cannot be established completely are `unknown`.
 * @param request Repository coordinates, authorized transport, and number.
 * @returns Facts scoped to the pull request's current head.
 * @throws {ForgeError} For invalid input, missing pull requests, rate limits,
 * authentication, transport, or provider failures, and when the pull request
 * keeps changing while it is read.
 */
export async function readGitHubPullRequestFacts(
  request: GitHubPullRequestFactsRequest,
): Promise<ForgePullRequestFacts> {
  if (!Number.isSafeInteger(request.number) || request.number <= 0) {
    throw new ForgeError(
      'Pull-request number must be a positive integer',
      'INVALID_INPUT',
      { provider: 'github' },
    );
  }
  for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
    const facts = await readOnce(request);
    if (facts !== MOVED) return facts;
  }
  throw new ForgeError(
    'GitHub pull request changed while its facts were being read',
    'PROVIDER_ERROR',
    { provider: 'github', retryable: true },
  );
}
