# @happyvertical/repos

Standardized repository interface for GitHub, GitLab, Bitbucket, and Azure DevOps.

## Installation

```bash
pnpm add @happyvertical/repos
```

## Claude Code Context

Install Claude Code context files for AI-assisted development:

```bash
npx have-repos-context
```

This copies the package's `AGENT.md` documentation and `metadata.json` metadata to your project's `.claude/` directory, enabling Claude to provide better assistance when working with this package.

## Usage

```typescript
import { getRepository } from '@happyvertical/repos';

// Create a GitHub repository client
const repo = await getRepository({
  type: 'github',
  owner: 'happyvertical',
  repo: 'sdk',
  token: process.env.GITHUB_TOKEN
});

// Get issue
const issue = await repo.getIssue(352);

// Add labels
await repo.addLabels(352, ['type: feature', 'priority: high', 'size: xl']);

// Post comment
await repo.addComment(352, '## 🤖 AI Triage\n\n**Type**: feature...');

// Search for duplicates
const duplicates = await repo.searchIssues('kanban automation', {
  state: 'open',
  labels: ['type: feature'],
});
```

## Forge integrations

The additive forge surface is provider-neutral at its boundary and keeps the
existing `IRepository` API compatible. Provider operations return both data and
request-scoped metadata, including provider request IDs and rate limits.

### GitHub App installation authority

Create one `GitHubAppAuth` per request or background job. Do not retain it as a
process-global singleton. Installation tokens, in-flight token requests, expiry,
repository authorization, and revocation are isolated inside that instance.

```typescript
import { GitHubAppAuth } from '@happyvertical/repos';

const auth = new GitHubAppAuth({
  appId: process.env.GITHUB_APP_ID!,
  privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
});

const installation = await auth.createInstallationContext({
  installationId: '1234',
  owner: 'happyvertical',
  repo: 'sdk',
});

const pullRequest = await installation.forge.getPullRequest(1151);
const check = await installation.forge.createCheckRun({
  name: 'Work authority',
  headSha: pullRequest.data.headSha,
  status: 'completed',
  conclusion: 'success',
  output: {
    title: 'Authorized',
    summary: 'The exact pull-request head satisfies current authority.',
  },
});

console.log(check.metadata.requestId, check.metadata.rateLimit);
```

`createInstallationContext()` fails closed when GitHub rejects the
installation, the token is invalid or expired, or the requested repository is
not accessible to the installation token. Call `revoke()` to revoke
every still-live token issued by this scoped authority and permanently close
the local context. Local authority closes even if GitHub is unavailable;
`revoke()` reports the remote failure and may be retried.

### Organization repository listing

`listOrganizationRepositories()` returns every repository of an organization
(archived included) with an activity summary, read-only, using one GraphQL
request per page of repositories (default 50).

```typescript
import { listOrganizationRepositories } from '@happyvertical/repos';

const { repositories, requests } = await listOrganizationRepositories({
  owner: 'happyvertical',
  token: process.env.GITHUB_TOKEN, // read-only token is enough
});
// { owner, name, description, defaultBranch, url, isPrivate, archived,
//   pushedAt, openPullRequestCount, latestRelease: {tag, publishedAt, url}|null,
//   ciState: 'success'|'failure'|'pending'|'none' }
```

`ciState` rolls up checks and statuses on the default-branch head commit
(`none` when there are none or the repository is empty). `defaultBranch` is
`null` for empty repositories. Pass `transport` (for example from a GitHub App
installation) instead of `token`, and `fetch` (and `baseUrl`, the API host root
that serves `/graphql`) for tests. Failures throw `ForgeError`.

### Signed webhooks

Give the verifier the exact bytes received from the HTTP server. Do not decode,
parse, normalize, or reserialize the body first. `verifyAndNormalize()` verifies
the HMAC-SHA256 signature with constant-time comparisons before decoding JSON.
The first secret is current; later entries permit bounded secret rotation.

```typescript
import { GitHubWebhookVerifier } from '@happyvertical/repos';

const webhooks = new GitHubWebhookVerifier({
  secrets: [process.env.GITHUB_WEBHOOK_SECRET!],
});

// rawBody must be the unchanged Uint8Array from the request.
const event = webhooks.verifyAndNormalize(rawBody, request.headers);

console.log(event.deliveryId, event.observation.kind, event.raw);
```

Normalized observations cover installation/repository changes, pull requests,
reviews, inline review comments (`review_comment`), conversation comments
(`comment`), pushes, commit statuses, check runs/suites, workflow runs
(`workflow_run`), merge groups, merges, deployments, and availability pings
while preserving the parsed provider payload in `raw`. Check and workflow-run
observations carry the associated pull requests the provider sends (none for
forks; correlate those by head SHA). A recognized event that lacks identity
needed for correlation normalizes to `unknown` with
`reason: 'malformed_payload'` and the missing field in `detail`; other events
normalize to `unknown` with `reason: 'unsupported_event'`. Persist `deliveryId`
under a unique constraint before applying an observation. The exported
`createGitHubWebhookFixture()` helper creates exact deterministic bytes and
signatures for duplicate, redelivery, delayed, and out-of-order integration
scenarios.

`correlateForgeEvent(envelope)` returns the repository, pull-request numbers,
head SHAs, and branch refs a delivery may affect.

### Forgejo

`ForgejoTransport`, `ForgejoForgeProvider`, `ForgejoWebhookVerifier`,
`normalizeForgejoWebhook()`, and `createForgejoWebhookFixture()` mirror the
GitHub surface. Behaviour was written against Forgejo v17.0.2 source and tested
with fixtures, not against a live instance or older releases.

```typescript
import {
  ForgejoForgeProvider,
  ForgejoTransport,
  ForgejoWebhookVerifier,
} from '@happyvertical/repos';

const forge = new ForgejoForgeProvider({
  owner: 'happyvertical',
  repo: 'sdk',
  transport: new ForgejoTransport({
    baseUrl: 'https://forge.example/api/v1',
    token: process.env.FORGEJO_TOKEN!,
  }),
});

// Configure the hook with the JSON content type.
const event = new ForgejoWebhookVerifier({
  secrets: process.env.FORGEJO_WEBHOOK_SECRET!,
}).verifyAndNormalize(rawBody, request.headers);
```

Unsupported or limited behaviour is explicit:

- `forge.capabilities` marks each feature `supported`, `derived`, or
  `unsupported`. Check runs and deployments throw `ForgeError` `UNSUPPORTED`
  rather than returning empty lists.
- Review deliveries carry no review id, commit, or time (`review.id` is `''`),
  inline review comments arrive as `review` observations, and pull-request sync
  deliveries have no before/after head.
- Forgejo sends no webhook for commit statuses, review dismissal, or
  conversation resolution; rely on cache expiry or a forced refresh.
- Readiness needs repository and issue read scopes. A protected base branch also
  needs repository admin access, because only administrators can read the full
  protection rule; without it the affected facts are `unknown`. Rules the SDK
  cannot evaluate (for example required signed commits or protected file
  patterns) also keep a pull request from reporting ready.

### Pull-request readiness

`GitHubForgeProvider` and `ForgejoForgeProvider` implement
`ForgeReadinessSource`. `ForgeReadinessCoordinator` turns their facts into the
flat answer
`{ mergeable, mergeStateStatus, requiredChecksState, unresolvedReviewThreads,
reviewsState, readyToMerge, blockerReason? }`, plus ordered `blockers`, the
resolved required checks, the underlying `facts`, and a `revision`.

```typescript
import { ForgeReadinessCoordinator } from '@happyvertical/repos';

// One per process; it coalesces reads across requests.
const readiness = new ForgeReadinessCoordinator();

const status = await readiness.getPullRequestStatus({
  authorizationScope: `installation:${installationId}`,
  source: installation.forge,
  input: {
    forgeProvider: 'github',
    repository: 'happyvertical/sdk',
    prNumber: 1619,
    headSha,
  },
});

// In the webhook handler, after signature verification:
const { affected } = readiness.observe(event);
```

Readiness fails closed. A fact the provider cannot answer, a head other than the
requested `headSha`, an upstream error, or a rate limit yields
`readyToMerge: false` with a `blockerReason`; `unresolvedReviewThreads` is `null`
when it could not be counted. Provider failures resolve to a snapshot with an
`upstream` blocker instead of throwing, never reuse an earlier ready answer, and
a rate limit backs off the whole authorization scope until it resets. On GitHub,
branches governed by a required-workflow ruleset never report ready, because the
required check names cannot be listed. GitHub Enterprise Server providers built
directly (not through `GitHubAppAuth`) need `graphqlUrl`.

Callers own `authorizationScope`: use a distinct value for every distinct
authority, and call `forget(scope)` when it is revoked. Reads, cache entries, and
backoff are never shared across scopes.

#### Ordering and reconciliation

Forges deliver webhooks late, repeatedly, concurrently, and out of order. Neither
receipt time nor commit time is the order of transitions, so:

- `observe()` treats a delivery only as an invalidation hint. Payload state is
  never applied; the next read asks the provider, which is authoritative.
- Duplicate delivery ids are ignored. A read that a newer hint overtakes is
  discarded and repeated, and fails closed (`superseded`) if the target keeps
  changing.
- `revision.headContinuity` is `initial`, `head_changed`, `possibly_changed`
  (same head, but a head transition was hinted since the previous read, as in
  A->B->A), or `no_change_observed`. Deliveries can be lost, so
  `no_change_observed` is not proof that the head never moved. Consumers own
  evidence epochs.
- Use `reconcile()` (or `refresh: true`) to require a provider read that starts
  after the call, for example before authorizing a merge or after an outage.

#### Placement

The coordinator is process-local. Invalidation reaches only the process that
called `observe()`, other processes rely on cache expiry (30 seconds by default,
5 while unsettled), and a shared cache adapter (any `@happyvertical/cache`
adapter fits `ForgeReadinessCache`) is not read across instances. Durable
delivery storage, cross-process fan-out, and resumable event streams belong to
SMRT's forge projection inbox and SSE endpoints; tenant authorization, evidence
invalidation policy, and merge authorization belong to the consuming
application. The SDK runs no polling loop.

### Buzz forge relay

`BuzzRelayClient` polls configured Buzz/Nostr relays and normalizes supported
forge kinds into provider-neutral `ForgeEventEnvelope` values. Production
events are verified with `nostr-tools` before normalization; the
`allowUnverifiedFixtures` option is solely for deterministic test fixtures.
When `channelIds` is set, accepted events must have a matching `channel` or
`h` tag. Kind-7 approvals need pull-request metadata or their referenced
kind-1617 patch; pass a kind-39002 members event and `roleFloor` to enforce
channel roles.

```typescript
import { BuzzRelayClient } from '@happyvertical/repos';

const buzz = new BuzzRelayClient({
  relays: ['https://relay.example/buzz'],
  channelIds: ['channel-hv'],
});
const events = await buzz.pollOnce();
```

### Errors and provider metadata

New forge APIs throw `ForgeError`, which exposes `code`, `provider`, `status`,
`requestId`, `rateLimit`, and `retryable`. Authentication and repository-scope
failures are not retryable. Network failures, transient provider failures, and
rate limits are identified explicitly; callers remain responsible for bounded
retry and durable delivery handling.

## Features

- **Platform-agnostic**: Works with GitHub, GitLab, Bitbucket, Azure DevOps
- **Type-safe**: Full TypeScript support
- **Consistent API**: Same interface across all platforms
- **Factory pattern**: Simple `getRepository()` function
- **Comprehensive**: Issues, PRs, labels, comments, assignments, search

## API

### Issues

- `getIssue(number)` - Get issue details
- `createIssue(data)` - Create new issue
- `updateIssue(number, data)` - Update issue
- `closeIssue(number)` - Close issue

### Labels

- `addLabels(issueNumber, labels)` - Add labels to issue
- `removeLabel(issueNumber, label)` - Remove label from issue
- `createLabel(label)` - Create repository label
- `updateLabel(name, label)` - Update existing label
- `listLabels()` - List all repository labels

### Comments

- `addComment(issueNumber, body)` - Add comment to issue
- `updateComment(commentId, body)` - Update existing comment
- `deleteComment(commentId)` - Delete comment
- `listComments(issueNumber)` - List all comments on issue

### Assignments

- `assignIssue(issueNumber, assignees)` - Assign users to issue
- `unassignIssue(issueNumber, assignees)` - Unassign users from issue

### Pull Requests

- `getPullRequest(number)` - Get PR details
- `createPullRequest(data)` - Create new PR
- `mergePullRequest(number, method)` - Merge PR

### Search

- `searchIssues(query, filters)` - Search issues with filters

### Node IDs (for Projects V2)

- `getIssueNodeId(issueNumber)` - Get GraphQL node ID for issue
- `getPRNodeId(prNumber)` - Get GraphQL node ID for PR

### Commit statuses and checks

The GitHub repository implementation also provides additive legacy-interface
extensions:

- `createCommitStatus(input)` and `listCommitStatuses(sha)`
- `createCheckRun(input)`, `updateCheckRun(id, input)`, and
  `listCheckRuns(sha)`

These methods are optional on `IRepository`, preserving third-party adapter
implementations compiled against the existing contract. Prefer
`GitHubForgeProvider` for new provider-neutral integrations and response
metadata. Status and check reads collect every provider page, and check reads
include reruns (`filter=all`); forge response metadata reports the number of
pages and total results observed.

## Supported Platforms

- ✅ **GitHub** - Full support
- ⏳ **GitLab** - Coming soon
- ⏳ **Bitbucket** - Coming soon
- ⏳ **Azure DevOps** - Coming soon

## License

MIT
