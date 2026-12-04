/**
 * Pure correlation of a normalized forge delivery to the pull requests,
 * revisions, and refs whose readiness it may have changed.
 *
 * A correlation is an invalidation hint only. It carries identities, never
 * state, and says nothing about ordering relative to other deliveries.
 */
import type {
  ForgeEventEnvelope,
  ForgeProvider,
  ForgePullRequestCorrelation,
  ForgePullRequestRef,
} from './types.js';

/**
 * Narrowest identity a delivery can be tied to. `provider` means the delivery
 * could not be tied to a repository although it might affect one, so every
 * repository of the provider must be treated as affected.
 */
export type ForgeEventCorrelationScope =
  | 'installation'
  | 'none'
  | 'provider'
  | 'pull_request'
  | 'repository'
  | 'revision';

/** Identities a delivery may affect. */
export interface ForgeEventCorrelation {
  provider: ForgeProvider;
  /** Repository `fullName` (`owner/name`) as delivered. */
  repository?: string;
  scope: ForgeEventCorrelationScope;
  /** Valid positive pull-request numbers, ascending. */
  pullRequestNumbers: number[];
  /** Lower-cased commit SHAs (all-zero SHAs excluded), sorted. */
  headShas: string[];
  /** Short branch names (`refs/heads/` stripped), sorted. */
  refs: string[];
  /** Head edge reported by a `pull_request` delivery. Not an ordering claim. */
  headTransition?: { beforeSha: string; afterSha: string };
}

const ZERO_SHA = /^0+$/;
const QUEUE_REF =
  /^(?:refs\/heads\/)?gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/i;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function shortRef(ref: unknown): string | undefined {
  if (typeof ref !== 'string' || ref.length === 0) return undefined;
  if (ref.startsWith('refs/heads/')) {
    const name = ref.slice('refs/heads/'.length);
    return name.length > 0 ? name : undefined;
  }
  if (ref.startsWith('refs/')) return undefined;
  return ref;
}

class Builder {
  readonly numbers = new Set<number>();
  readonly shas = new Set<string>();
  readonly refs = new Set<string>();
  /** A delivered identity was missing or invalid. */
  malformed = false;

  number(value: unknown): void {
    if (isPositiveInteger(value)) this.numbers.add(value);
    else this.malformed = true;
  }

  sha(value: unknown): void {
    if (typeof value === 'string' && value.length > 0) {
      if (!ZERO_SHA.test(value)) this.shas.add(value.toLowerCase());
    }
  }

  ref(value: unknown): void {
    const name = shortRef(value);
    if (name !== undefined) this.refs.add(name);
  }

  pullRequest(pr: ForgePullRequestRef | ForgePullRequestCorrelation): void {
    this.number(pr?.number);
    this.sha(pr?.headSha);
    this.ref(pr?.headRef);
  }
}

/**
 * Maps a normalized delivery to the identities whose readiness it may affect.
 *
 * Fails toward over-invalidation: a delivery whose pull-request identity is
 * missing or invalid widens to the repository, and an unrecognized event with a
 * repository widens to that repository. Tag pushes, availability notices, and
 * plain issue comments affect nothing.
 */
export function correlateForgeEvent(
  envelope: ForgeEventEnvelope,
): ForgeEventCorrelation {
  const provider = envelope.provider;
  const repository =
    typeof envelope.repository?.fullName === 'string' &&
    envelope.repository.fullName.length > 0
      ? envelope.repository.fullName
      : undefined;
  const hasInstallation =
    typeof envelope.installation?.id === 'string' &&
    envelope.installation.id.length > 0;
  const b = new Builder();
  let base: ForgeEventCorrelationScope = 'none';
  let headTransition: ForgeEventCorrelation['headTransition'];
  const observation = envelope.observation;

  switch (observation?.kind) {
    case 'pull_request':
      base = 'pull_request';
      b.pullRequest(observation.pullRequest);
      if (
        typeof observation.headTransition?.beforeSha === 'string' &&
        typeof observation.headTransition.afterSha === 'string'
      ) {
        headTransition = {
          beforeSha: observation.headTransition.beforeSha.toLowerCase(),
          afterSha: observation.headTransition.afterSha.toLowerCase(),
        };
        b.sha(headTransition.beforeSha);
        b.sha(headTransition.afterSha);
      }
      break;
    case 'merge':
      base = 'pull_request';
      b.pullRequest(observation.pullRequest);
      // The base moved: other pull requests into it may now be behind.
      b.ref(observation.pullRequest?.baseRef);
      break;
    case 'review':
      base = 'pull_request';
      b.pullRequest(observation.pullRequest);
      b.sha(observation.review?.commitSha);
      break;
    case 'review_comment':
      base = 'pull_request';
      b.pullRequest(observation.pullRequest);
      break;
    case 'comment':
      if (observation.subject?.type === 'pull_request') {
        base = 'pull_request';
        b.number(observation.subject.number);
      } else if (observation.subject?.type !== 'issue') {
        base = 'repository';
      }
      break;
    case 'check':
    case 'workflow_run': {
      const head =
        observation.kind === 'check'
          ? observation.check?.headSha
          : observation.workflowRun?.headSha;
      if (observation.kind === 'workflow_run') {
        b.ref(observation.workflowRun?.headBranch);
      }
      if (typeof head !== 'string' || head.length === 0) b.malformed = true;
      b.sha(head);
      const prs = observation.pullRequests ?? [];
      for (const pr of prs) b.pullRequest(pr);
      base = prs.length > 0 ? 'pull_request' : 'revision';
      break;
    }
    case 'status': {
      base = 'revision';
      const sha = observation.status?.sha;
      if (typeof sha !== 'string' || sha.length === 0) b.malformed = true;
      b.sha(sha);
      break;
    }
    case 'push': {
      const ref = observation.ref;
      if (typeof ref === 'string' && ref.startsWith('refs/tags/')) break;
      const name = shortRef(ref);
      if (name === undefined) {
        base = 'repository';
        break;
      }
      base = 'revision';
      b.ref(name);
      b.sha(observation.afterSha);
      b.sha(observation.beforeSha);
      break;
    }
    case 'merge_group': {
      base = 'revision';
      b.sha(observation.headSha);
      b.ref(observation.baseRef);
      const match =
        typeof observation.headRef === 'string' &&
        observation.headRef.length <= 1024
          ? QUEUE_REF.exec(observation.headRef)
          : null;
      if (match) {
        b.number(Number(match[1]));
        base = 'pull_request';
      }
      if (
        typeof observation.headSha !== 'string' ||
        observation.headSha.length === 0
      ) {
        b.malformed = true;
      }
      break;
    }
    case 'deployment': {
      // Deployment status can gate merges; tie it to its revision when known.
      const sha = observation.deployment?.sha;
      if (typeof sha === 'string' && sha.length > 0) {
        base = 'revision';
        b.sha(sha);
      }
      break;
    }
    case 'repository':
      base = 'repository';
      break;
    case 'installation':
      base = 'installation';
      break;
    case 'availability':
      break;
    default:
      // Unknown or unreadable: branch protection, rulesets, thread resolution,
      // and malformed deliveries all land here. Over-invalidate.
      base = repository !== undefined ? 'repository' : 'installation';
      break;
  }

  let scope: ForgeEventCorrelationScope = base;
  if ((scope === 'pull_request' || scope === 'revision') && b.malformed) {
    scope = 'repository';
  }
  if (
    (scope === 'pull_request' ||
      scope === 'revision' ||
      scope === 'repository') &&
    repository === undefined
  ) {
    scope = 'provider';
  }
  if (scope === 'installation' && !hasInstallation) {
    scope = observation?.kind === 'installation' ? 'provider' : 'none';
  }

  const narrow = scope === 'pull_request' || scope === 'revision';
  return {
    provider,
    ...(repository === undefined ? {} : { repository }),
    scope,
    pullRequestNumbers: narrow ? [...b.numbers].sort((x, y) => x - y) : [],
    headShas: narrow ? [...b.shas].sort() : [],
    refs: narrow ? [...b.refs].sort() : [],
    ...(headTransition === undefined ? {} : { headTransition }),
  };
}
