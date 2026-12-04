---
'@happyvertical/repos': minor
---

Add provider-neutral pull-request readiness: authoritative facts from `GitHubForgeProvider` and a new Forgejo adapter (`ForgejoTransport`, `ForgejoForgeProvider`, `ForgejoWebhookVerifier`), pure evaluation (`evaluatePullRequestReadiness`), and a process-local `ForgeReadinessCoordinator` that coalesces lazy reads per authorization scope, fences stale responses, treats deliveries as invalidation hints, and fails closed on unknown facts, upstream errors, and rate limits.

GitHub webhooks now normalize `pull_request_review_comment`, `issue_comment`, and `workflow_run`, and attach pull-request correlation to check events. Type and behaviour notes for upgraders: `ForgeObservation` gains `comment`, `review_comment`, and `workflow_run` members and `ForgeErrorCode` gains `UNSUPPORTED` (exhaustive switches need new cases); recognized events missing correlation identity now normalize to `unknown` with `reason: 'malformed_payload'` instead of an observation with empty placeholders.
