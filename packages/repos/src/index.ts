/**
 * @happyvertical/repos - Standardized repository interface
 *
 * Provides a unified interface for repository operations across GitHub, GitLab,
 * Bitbucket, and Azure DevOps, plus provider-neutral forge integrations for
 * GitHub, Forgejo, and Buzz.
 *
 * @example
 * ```typescript
 * import { getRepository } from '@happyvertical/repos';
 *
 * const repo = await getRepository({
 *   type: 'github',
 *   owner: 'happyvertical',
 *   repo: 'sdk',
 *   token: process.env.GITHUB_TOKEN
 * });
 *
 * const issue = await repo.getIssue(352);
 * await repo.addLabels(352, ['type: feature']);
 * ```
 */

export type {
  BuzzChannelRole,
  BuzzForgeKind,
  BuzzRelayClientOptions,
  BuzzRelaySubscription,
  BuzzRoleResolution,
  NostrForgeEvent,
} from './buzz/index.js';
export {
  BUZZ_FIXTURE_PUBKEYS,
  BUZZ_FORGE_KINDS,
  BuzzRelayClient,
  channelIdFromEvent,
  computeNostrEventId,
  createApprovalFixture,
  createBuzzConvergenceSequences,
  createBuzzFixtureEvent,
  createMembersFixture,
  createPatchFixture,
  createRefUpdateFixture,
  createRepositoryAnnouncementFixture,
  createStatusFixture,
  normalizeBuzzEvent,
  resolveBuzzChannelRole,
  roleMeetsFloor,
  verifyAndNormalizeBuzzEvent,
  verifyNostrEventSignature,
} from './buzz/index.js';
export {
  RepositoryError,
  RepositoryErrorCode,
} from './errors.js';
export { getRepository } from './factory.js';
export type {
  ForgeHeadContinuity,
  ForgeInvalidationSelector,
  ForgeObserveResult,
  ForgePullRequestSnapshot,
  ForgePullRequestStatusRequest,
  ForgeReadinessCache,
  ForgeReadinessCoordinatorOptions,
  ForgeSnapshotRevision,
  ForgeUpstreamBlocker,
  ForgeUpstreamBlockerCode,
} from './forge/coordinator.js';
export { ForgeReadinessCoordinator } from './forge/coordinator.js';
export type {
  ForgeEventCorrelation,
  ForgeEventCorrelationScope,
} from './forge/correlation.js';
export { correlateForgeEvent } from './forge/correlation.js';
export type { ForgeErrorCode } from './forge/errors.js';
export {
  ForgeError,
  ForgeSignatureError,
} from './forge/errors.js';
export type {
  ForgeReadinessBlocker,
  ForgeReadinessBlockerCode,
  ForgeReadinessEvaluation,
  ForgeRequiredChecksResolution,
  ForgeResolvedRequiredCheck,
} from './forge/readiness.js';
export {
  evaluatePullRequestReadiness,
  resolveRequiredChecks,
} from './forge/readiness.js';
export type {
  ForgeFact,
  ForgeHeadCheck,
  ForgeMergeability,
  ForgeMergeabilityFact,
  ForgeMergeStateStatus,
  ForgePullRequestFacts,
  ForgePullRequestStatus,
  ForgePullRequestStatusInput,
  ForgeReadinessSource,
  ForgeRequiredCheck,
  ForgeRequiredChecksFact,
  ForgeRequiredChecksState,
  ForgeReviewsFact,
  ForgeReviewsState,
  ForgeReviewThreadsFact,
} from './forge/readiness-types.js';
export type {
  CheckRun,
  CheckRunOutput,
  CommitStatus,
  CreateCheckRunInput,
  CreateCommitStatusInput,
  ForgeActor,
  ForgeAvailabilityObservation,
  ForgeCapabilities,
  ForgeCapability,
  ForgeCheckConclusion,
  ForgeCheckObservation,
  ForgeCheckStatus,
  ForgeCommentObservation,
  ForgeCommentRef,
  ForgeDeploymentObservation,
  ForgeEventEnvelope,
  ForgeInstallationObservation,
  ForgeInstallationRef,
  ForgeMergeGroupObservation,
  ForgeMergeObservation,
  ForgeObservation,
  ForgeOperations,
  ForgeProvider,
  ForgePullRequestCorrelation,
  ForgePullRequestObservation,
  ForgePullRequestRef,
  ForgePushObservation,
  ForgeRateLimit,
  ForgeRepositoryObservation,
  ForgeRepositoryRef,
  ForgeResponse,
  ForgeResponseMetadata,
  ForgeReviewCommentObservation,
  ForgeReviewObservation,
  ForgeStatusObservation,
  ForgeTransport,
  ForgeTransportRequest,
  ForgeUnknownObservation,
  ForgeWorkflowRunObservation,
  UpdateCheckRunInput,
} from './forge/types.js';
export type { ForgejoWebhookFixture } from './forgejo/fixtures.js';
export { createForgejoWebhookFixture } from './forgejo/fixtures.js';
export type { ForgejoForgeProviderOptions } from './forgejo/forge.js';
export {
  FORGEJO_CAPABILITIES,
  ForgejoForgeProvider,
} from './forgejo/forge.js';
export type {
  ForgejoTokenSource,
  ForgejoTransportOptions,
} from './forgejo/transport.js';
export { ForgejoTransport } from './forgejo/transport.js';
export type {
  ForgejoWebhookHeaders,
  ForgejoWebhookVerifierOptions,
} from './forgejo/webhooks.js';
export {
  ForgejoWebhookVerifier,
  normalizeForgejoWebhook,
} from './forgejo/webhooks.js';
export type {
  GitHubAppAuthOptions,
  GitHubAppCredentials,
  GitHubInstallationContext,
  GitHubInstallationScope,
} from './github/app.js';
export {
  createGitHubAppJwt,
  GitHubAppAuth,
} from './github/app.js';
export type { GitHubWebhookFixture } from './github/fixtures.js';
export { createGitHubWebhookFixture } from './github/fixtures.js';
export type { GitHubForgeProviderOptions } from './github/forge.js';
export { GitHubForgeProvider } from './github/forge.js';
export { GitHubRepository } from './github/index.js';
export type {
  GitHubCiState,
  GitHubLatestRelease,
  GitHubRepositorySummary,
  ListOrganizationRepositoriesOptions,
  OrganizationRepositoryListing,
} from './github/organization.js';
export { listOrganizationRepositories } from './github/organization.js';
export type { GitHubPullRequestFactsRequest } from './github/readiness.js';
export {
  GITHUB_FORGE_CAPABILITIES,
  readGitHubPullRequestFacts,
} from './github/readiness.js';
export type {
  GitHubTokenSource,
  GitHubTransportOptions,
} from './github/transport.js';
export {
  GitHubTransport,
  resolveGitHubGraphqlUrl,
} from './github/transport.js';
export type {
  GitHubWebhookHeaders,
  GitHubWebhookVerifierOptions,
} from './github/webhooks.js';
export {
  GitHubWebhookVerifier,
  normalizeGitHubWebhook,
} from './github/webhooks.js';
export type { IssueTemplate, TemplateField } from './parsing.js';
export {
  detectTemplateFromLabels,
  fetchIssueTemplates,
  getIssueField,
  loadIssueTemplate,
  parseIssueBody,
  parseIssueTemplate,
  renderIssueBody,
  updateIssueField,
} from './parsing.js';
export type {
  Branch,
  Comment,
  CreateFromTemplateOptions,
  CreateIssueInput,
  CreatePRInput,
  IRepository,
  Issue,
  Label,
  MergeMethod,
  PullRequest,
  Repository,
  RepositoryConfig,
  SearchFilters,
  UpdateIssueInput,
  User,
} from './types.js';
