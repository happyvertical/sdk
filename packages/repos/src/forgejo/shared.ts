/** Internal payload parsing and pagination shared by the Forgejo adapter. */
import { ForgeError } from '../forge/errors.js';
import type {
  ForgePullRequestRef,
  ForgeRepositoryRef,
  ForgeResponse,
  ForgeResponseMetadata,
  ForgeTransport,
} from '../forge/types.js';

/** Requested page size. Instances may cap it lower (`MAX_RESPONSE_ITEMS`). */
const PAGE_SIZE = 50;
/** Default upper bound on page requests for one listing. */
export const DEFAULT_MAX_PAGES = 50;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function optionalDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function providerError(message: string, retryable = false): ForgeError {
  return new ForgeError(message, 'PROVIDER_ERROR', {
    provider: 'forgejo',
    retryable,
  });
}

/** A listing whose completeness could not be established. */
export class ForgejoIncompleteReadError extends ForgeError {
  constructor(message: string) {
    super(message, 'PROVIDER_ERROR', { provider: 'forgejo', retryable: true });
    this.name = 'ForgejoIncompleteReadError';
  }
}

/**
 * Reads pages until an empty one. Forgejo may cap the page size below the
 * requested one, and filters some entries after paginating, so a short page
 * says nothing and an empty page ends the listing only once the offsets read
 * cover `X-Total-Count`.
 * @throws {ForgejoIncompleteReadError} When a page is not a list, the total
 * shrinks mid-read, or the page cap is reached.
 */
export async function paginateForgejo(
  transport: ForgeTransport,
  path: string,
  options: {
    maxPages: number;
    signal?: AbortSignal;
    /** Treat 404 on the first page as an absent, empty listing. */
    missingIsEmpty?: boolean;
  },
): Promise<{
  items: unknown[];
  totalCount?: number;
  metadata: ForgeResponseMetadata;
}> {
  const separator = path.includes('?') ? '&' : '?';
  const items: unknown[] = [];
  let totalCount: number | undefined;
  let largestPage = 0;
  for (let page = 1; page <= options.maxPages; page += 1) {
    let response: ForgeResponse<unknown>;
    try {
      response = await transport.request({
        method: 'GET',
        path: `${path}${separator}limit=${PAGE_SIZE}&page=${page}`,
        signal: options.signal,
      });
    } catch (error) {
      if (
        options.missingIsEmpty &&
        page === 1 &&
        error instanceof ForgeError &&
        error.code === 'NOT_FOUND'
      ) {
        return {
          items,
          totalCount: 0,
          metadata: { provider: 'forgejo', status: 404 },
        };
      }
      throw error;
    }
    if (!Array.isArray(response.data)) {
      throw new ForgejoIncompleteReadError('Forgejo listing is not an array');
    }
    const total = response.metadata.pagination?.totalCount;
    if (total !== undefined) {
      if (totalCount !== undefined && total < totalCount) {
        throw new ForgejoIncompleteReadError(
          'Forgejo listing shrank while it was being read',
        );
      }
      totalCount = total;
    }
    items.push(...response.data);
    largestPage = Math.max(largestPage, response.data.length);
    if (
      response.data.length === 0 &&
      (totalCount === undefined ||
        items.length >= totalCount ||
        page * Math.max(largestPage, 1) >= totalCount)
    ) {
      return {
        items,
        totalCount,
        metadata: {
          ...response.metadata,
          pagination: { pages: page, totalCount: totalCount ?? items.length },
        },
      };
    }
  }
  throw new ForgejoIncompleteReadError(
    `Forgejo listing exceeded ${options.maxPages} pages`,
  );
}

export function repositoryRef(value: unknown): ForgeRepositoryRef | undefined {
  const data = record(value);
  const fullName = optionalString(data.full_name);
  const owner =
    optionalString(record(data.owner).login) ?? fullName?.split('/')[0];
  const name = optionalString(data.name) ?? fullName?.split('/')[1];
  if (!owner || !name) return undefined;
  return {
    id: isPositiveInteger(data.id) ? String(data.id) : undefined,
    owner,
    name,
    fullName: fullName ?? `${owner}/${name}`,
    defaultBranch: optionalString(data.default_branch),
    private: typeof data.private === 'boolean' ? data.private : undefined,
    url: optionalString(data.html_url),
  };
}

/**
 * Forgejo reports `refs/pull/N/head` as the head ref of AGit and
 * deleted-branch pull requests; `label` then carries the branch name.
 */
function branchName(branch: Record<string, unknown>): string | undefined {
  const ref = optionalString(branch.ref);
  if (ref === undefined || ref.startsWith('refs/pull/')) {
    return optionalString(branch.label);
  }
  return ref.replace(/^refs\/heads\//, '');
}

/** Lenient normalization; callers validate the identity they depend on. */
export function pullRequestRef(value: unknown): ForgePullRequestRef {
  const data = record(value);
  const head = record(data.head);
  const base = record(data.base);
  return {
    id: isPositiveInteger(data.id) ? String(data.id) : undefined,
    number: isPositiveInteger(data.number) ? data.number : Number.NaN,
    state: data.state === 'closed' ? 'closed' : 'open',
    draft: typeof data.draft === 'boolean' ? data.draft : undefined,
    headSha: optionalString(head.sha) ?? '',
    headRef: branchName(head),
    baseSha: optionalString(base.sha),
    baseRef: branchName(base),
    merged: typeof data.merged === 'boolean' ? data.merged : undefined,
    mergeCommitSha: optionalString(data.merge_commit_sha),
    url: optionalString(data.html_url),
  };
}
