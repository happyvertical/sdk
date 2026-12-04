import type { ForgeProvider } from './types.js';

/** Whether the head can be merged into the base without conflicts. */
export type ForgeMergeability = 'conflicting' | 'mergeable' | 'unknown';

/** Normalized overall merge state of a pull request. */
export type ForgeMergeStateStatus =
  | 'behind'
  | 'blocked'
  | 'clean'
  | 'closed'
  | 'dirty'
  | 'draft'
  | 'has_hooks'
  | 'merged'
  | 'unknown'
  | 'unstable';

/** Combined state of every check the base branch requires. */
export type ForgeRequiredChecksState =
  | 'failure'
  | 'none'
  | 'pending'
  | 'success'
  | 'unknown';

/** Review disposition of a pull request. */
export type ForgeReviewsState =
  | 'approved'
  | 'changes_requested'
  | 'not_required'
  | 'review_required'
  | 'unknown';

/** Input identifying one pull-request status read. */
export interface ForgePullRequestStatusInput {
  forgeProvider: ForgeProvider;
  /** `owner/name`. */
  repository: string;
  prNumber: number;
  /** When given, readiness is only reported for exactly this head. */
  headSha?: string;
}

/** Flat readiness answer for one pull request. */
export interface ForgePullRequestStatus {
  mergeable: ForgeMergeability;
  mergeStateStatus: ForgeMergeStateStatus;
  requiredChecksState: ForgeRequiredChecksState;
  /** `null` when the count could not be established. */
  unresolvedReviewThreads: number | null;
  reviewsState: ForgeReviewsState;
  readyToMerge: boolean;
  /** Present exactly when `readyToMerge` is false. */
  blockerReason?: string;
}

/**
 * One provider fact. Anything other than `known` blocks readiness: absence of
 * information is never treated as satisfaction.
 */
export type ForgeFact<T> =
  | { status: 'known'; value: T }
  | { status: 'unknown' | 'unsupported'; reason: string };

/** Provider answer about merging, before readiness evaluation. */
export interface ForgeMergeabilityFact {
  mergeable: ForgeMergeability;
  /**
   * Merge state reported by the provider. Omit when the provider has none; the
   * evaluator then derives it from the other facts.
   */
  mergeStateStatus?: ForgeMergeStateStatus;
  /** True when the base requires an up-to-date head and the head is behind. */
  behind?: boolean;
}

/** One check the base branch requires before merging. */
export interface ForgeRequiredCheck {
  /** Check-run name or commit-status context. Providers' glob syntax applies. */
  context: string;
  /** When set, only check runs published by this provider app satisfy it. */
  appId?: string;
  /** How `context` is compared. Defaults to `exact`. */
  match?: 'exact' | 'glob';
}

/** One check run or commit status observed on the exact head. */
export interface ForgeHeadCheck {
  id: string;
  source: 'check_run' | 'status';
  name: string;
  headSha: string;
  state: 'failure' | 'pending' | 'success';
  /** Raw provider conclusion or status value. */
  providerState?: string;
  appId?: string;
  /**
   * Runs sharing a source, name, app, and supersede key replace each other and
   * only the newest counts. Runs with different keys must all pass.
   */
  supersedeKey?: string;
  startedAt?: Date;
  completedAt?: Date;
  url?: string;
}

export interface ForgeRequiredChecksFact {
  required: readonly ForgeRequiredCheck[];
  /** Every check run and status on the exact head, required or not. */
  headChecks: readonly ForgeHeadCheck[];
}

export interface ForgeReviewThreadsFact {
  total: number;
  unresolved: number;
  /** Provider identities of unresolved threads, when available. */
  unresolvedIds: readonly string[];
}

export interface ForgeReviewsFact {
  state: Exclude<ForgeReviewsState, 'unknown'>;
  /** Omitted when the provider does not disclose the requirement. */
  requiredApprovals?: number;
  approvals: number;
  changesRequested: number;
}

/**
 * Provider-neutral facts about one pull request, read authoritatively from the
 * provider and scoped to `pullRequest.headSha`.
 */
export interface ForgePullRequestFacts {
  provider: ForgeProvider;
  /** `owner/name`. */
  repository: string;
  pullRequest: {
    number: number;
    state: 'closed' | 'open';
    merged: boolean;
    draft: boolean;
    headSha: string;
    headRef?: string;
    baseSha?: string;
    baseRef?: string;
    url?: string;
  };
  mergeability: ForgeFact<ForgeMergeabilityFact>;
  requiredChecks: ForgeFact<ForgeRequiredChecksFact>;
  reviewThreads: ForgeFact<ForgeReviewThreadsFact>;
  reviews: ForgeFact<ForgeReviewsFact>;
}

/** Repository-scoped, authorized reader of authoritative pull-request facts. */
export interface ForgeReadinessSource {
  readonly provider: ForgeProvider;
  /** `owner/name` this source is bound to. */
  readonly repository: string;
  /**
   * Reads current facts from the provider. A fact the provider cannot answer is
   * returned as `unknown` or `unsupported`; authentication, rate-limit,
   * transport, and provider failures throw so callers can back off.
   * @throws {ForgeError}
   */
  getPullRequestFacts(
    number: number,
    options?: { signal?: AbortSignal },
  ): Promise<ForgePullRequestFacts>;
}
