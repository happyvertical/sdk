import { ForgeError } from '../forge/errors.js';
import type {
  ForgePullRequestFacts,
  ForgeReadinessSource,
} from '../forge/readiness-types.js';
import type {
  CheckRun,
  CommitStatus,
  CreateCheckRunInput,
  CreateCommitStatusInput,
  ForgeCapabilities,
  ForgeOperations,
  ForgePullRequestRef,
  ForgeRepositoryRef,
  ForgeResponse,
  ForgeTransport,
  UpdateCheckRunInput,
} from '../forge/types.js';
import { readForgejoPullRequestFacts } from './readiness.js';
import {
  DEFAULT_MAX_PAGES,
  ForgejoIncompleteReadError,
  isPositiveInteger,
  optionalDate,
  optionalString,
  paginateForgejo,
  providerError,
  pullRequestRef,
  record,
  repositoryRef,
} from './shared.js';

/** Repository coordinates and transport for a Forgejo forge provider. */
export interface ForgejoForgeProviderOptions {
  owner: string;
  repo: string;
  transport: ForgeTransport;
  /** Upper bound on page requests per listing; exceeding it fails closed. */
  maxPages?: number;
}

/** Feature support of the Forgejo adapter. */
export const FORGEJO_CAPABILITIES: ForgeCapabilities = Object.freeze({
  check_runs: 'unsupported',
  commit_statuses: 'supported',
  deployments: 'unsupported',
  merge_queue: 'unsupported',
  mergeability: 'derived',
  required_checks: 'derived',
  review_decision: 'derived',
  review_threads: 'derived',
  workflow_runs: 'supported',
});

function unsupported<T>(feature: string): Promise<T> {
  return Promise.reject(
    new ForgeError(`Forgejo does not support ${feature}`, 'UNSUPPORTED', {
      provider: 'forgejo',
    }),
  );
}

function commitStatus(value: unknown, sha: string): CommitStatus {
  const data = record(value);
  const context = optionalString(data.context);
  // Forgejo serializes the state of a commit status as `status`.
  const state = optionalString(data.status);
  if (!isPositiveInteger(data.id) || !context || !state) {
    throw providerError('Forgejo returned a malformed commit status');
  }
  return {
    id: String(data.id),
    sha,
    state,
    context,
    description: optionalString(data.description),
    targetUrl: optionalString(data.target_url),
    createdAt: optionalDate(data.created_at),
    raw: value,
  };
}

/**
 * Repository-scoped Forgejo implementation of provider-neutral forge
 * operations and readiness facts. Features Forgejo's API lacks reject with
 * `ForgeError` code `UNSUPPORTED` instead of returning empty results.
 *
 * Readiness needs a token with repository and issue read scopes. A protected
 * base branch additionally needs repository admin access, because Forgejo only
 * discloses the full protection rule to administrators; without it
 * mergeability is `unknown`.
 */
export class ForgejoForgeProvider
  implements ForgeOperations, ForgeReadinessSource
{
  readonly provider = 'forgejo';
  readonly repository: string;
  readonly capabilities: ForgeCapabilities = FORGEJO_CAPABILITIES;
  private readonly transport: ForgeTransport;
  private readonly path: string;
  private readonly maxPages: number;

  /**
   * Creates a repository-scoped Forgejo forge provider.
   * @param options Repository coordinates and authenticated transport.
   * @throws {ForgeError} When coordinates or the page cap are invalid.
   */
  constructor(options: ForgejoForgeProviderOptions) {
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    if (!options.owner || !options.repo || !isPositiveInteger(maxPages)) {
      throw new ForgeError(
        'Forgejo owner, repository, and a positive page cap are required',
        'CONFIGURATION_ERROR',
        { provider: 'forgejo' },
      );
    }
    this.repository = `${options.owner}/${options.repo}`;
    this.transport = options.transport;
    this.path = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
    this.maxPages = maxPages;
  }

  /** @returns Normalized repository data and request metadata. */
  async getRepository(): Promise<ForgeResponse<ForgeRepositoryRef>> {
    const response = await this.transport.request({
      method: 'GET',
      path: this.path,
    });
    const data = repositoryRef(response.data);
    if (!data) throw providerError('Forgejo returned a malformed repository');
    return { ...response, data };
  }

  /**
   * Returns one normalized pull request.
   * @param number Repository-local pull-request number.
   * @returns Pull-request data and request metadata.
   * @throws {ForgeError} When Forgejo rejects the request or the payload is malformed.
   */
  async getPullRequest(
    number: number,
  ): Promise<ForgeResponse<ForgePullRequestRef>> {
    const response = await this.transport.request({
      method: 'GET',
      path: `${this.path}/pulls/${number}`,
    });
    const data = pullRequestRef(response.data);
    if (data.number !== number) {
      throw providerError('Forgejo returned a malformed pull request');
    }
    return { ...response, data };
  }

  /**
   * Lists every raw provider review for one pull request.
   * @param number Repository-local pull-request number.
   * @returns All reviews and final-page request metadata.
   */
  async listPullRequestReviews(
    number: number,
  ): Promise<ForgeResponse<readonly unknown[]>> {
    const { items, metadata } = await paginateForgejo(
      this.transport,
      `${this.path}/pulls/${number}/reviews`,
      { maxPages: this.maxPages },
    );
    return { data: items, metadata };
  }

  /**
   * Returns one raw provider commit payload.
   * @param sha Exact commit SHA.
   * @returns Commit payload and request metadata.
   */
  getCommit(sha: string): Promise<ForgeResponse<unknown>> {
    return this.transport.request({
      method: 'GET',
      path: `${this.path}/git/commits/${encodeURIComponent(sha)}`,
    });
  }

  /**
   * Returns complete normalized commit-status history, newest first.
   * @param sha Exact commit SHA.
   * @returns All status pages and final-page request metadata.
   * @throws {ForgeError} When the history cannot be read completely.
   */
  async listCommitStatuses(
    sha: string,
  ): Promise<ForgeResponse<readonly CommitStatus[]>> {
    const { items, totalCount, metadata } = await paginateForgejo(
      this.transport,
      `${this.path}/statuses/${encodeURIComponent(sha)}?sort=highestindex`,
      { maxPages: this.maxPages },
    );
    const statuses = new Map(
      items.map((item) => {
        const status = commitStatus(item, sha);
        return [status.id, status];
      }),
    );
    if (totalCount !== undefined && statuses.size < totalCount) {
      throw new ForgejoIncompleteReadError(
        'Forgejo commit status history is incomplete',
      );
    }
    return {
      data: [...statuses.values()].sort((a, b) => Number(b.id) - Number(a.id)),
      metadata,
    };
  }

  /**
   * Publishes one commit status.
   * @param input Exact SHA and status attributes.
   * @returns Published status and request metadata.
   */
  async createCommitStatus(
    input: CreateCommitStatusInput,
  ): Promise<ForgeResponse<CommitStatus>> {
    const response = await this.transport.request({
      method: 'POST',
      path: `${this.path}/statuses/${encodeURIComponent(input.sha)}`,
      body: {
        state: input.state,
        context: input.context,
        description: input.description,
        target_url: input.targetUrl,
      },
    });
    return { ...response, data: commitStatus(response.data, input.sha) };
  }

  /** @throws {ForgeError} Always `UNSUPPORTED`; Forgejo has no check runs. */
  listCheckRuns(_sha: string): Promise<ForgeResponse<readonly CheckRun[]>> {
    return unsupported('check runs');
  }

  /** @throws {ForgeError} Always `UNSUPPORTED`; publish a commit status instead. */
  createCheckRun(
    _input: CreateCheckRunInput,
  ): Promise<ForgeResponse<CheckRun>> {
    return unsupported('check runs');
  }

  /** @throws {ForgeError} Always `UNSUPPORTED`. */
  updateCheckRun(
    _id: string,
    _input: UpdateCheckRunInput,
  ): Promise<ForgeResponse<CheckRun>> {
    return unsupported('check runs');
  }

  /** @throws {ForgeError} Always `UNSUPPORTED`; Forgejo has no deployments API. */
  listDeployments(_options?: {
    sha?: string;
    environment?: string;
    limit?: number;
  }): Promise<ForgeResponse<unknown[]>> {
    return unsupported('deployments');
  }

  /** @throws {ForgeError} Always `UNSUPPORTED`. */
  getDeployment(_id: string): Promise<ForgeResponse<unknown>> {
    return unsupported('deployments');
  }

  /**
   * Reads authoritative readiness facts for one pull request.
   * @param number Repository-local pull-request number.
   * @param options Optional cancellation signal.
   * @returns Facts scoped to the exact current head.
   * @throws {ForgeError} For authentication, rate-limit, transport, and
   * provider failures.
   */
  getPullRequestFacts(
    number: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<ForgePullRequestFacts> {
    return readForgejoPullRequestFacts(
      {
        transport: this.transport,
        repository: this.repository,
        repositoryPath: this.path,
        maxPages: this.maxPages,
        signal: options.signal,
      },
      number,
    );
  }
}
