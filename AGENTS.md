# Repository Agent Instructions

<!-- hv-managed-policy:start revision=2.0.0 sha256=bd76dc0b759c026883bd7ed2348fe19939938f724d762b77262163804e70a686 -->

## Shared development kernel

- Be concise. Load detailed SOP skills only when the task triggers them.
- Read `.agents/project.yaml` and nearest `AGENTS.md` files before work; when `work-happy-cli` is configured, read project SDD, Roadmap, and Facts at task start.
- Claim tracked work before editing (`$claim-issue`: `agent: implementation` + `<!-- hv-claim -->` on GitHub, or fenced `work_items_claim` on Work). Never overlap a live claim. Bundle related small fixes on one branch and pull request (`$implement`).
- Read and edit directly for single-slice tasks; use `$foreman` or subagents mapped via `$HV_CONFIG_DIR/generated/model-targets.yaml` (`fastest`, `balanced`, `advanced`, `smartest`) when fanning out across multiple items or noisy builds.
- Treat local validation as the authoritative quality gate (do not rely on automated forge CI or paid PR review bots, which may be quota-exhausted): run affected build, typecheck, lint, and tests locally (`cluster-test` or `hv-heavy -- CMD` when heavy), syntax-check touched `.github/workflows/*` files, and update affected docs before shipping.
- Run a bounded independent read-only local diff review (`$review-cycle` / `hv-review`, hard cap 2 passes) on behavior-changing changes after local tests pass: Pass 1 reviews `base..HEAD` (`CLEAN` -> ship); if Pass 1 requires code fixes for reachable bugs, security/auth/tenancy flaws, data loss, or contract breaks, commit them in one batch, rerun affected tests, and run 1 delta-only verification pass (`hv-review --verify-fix --base PRE_FIX_SHA --head HEAD --summary "..."`) — no multi-round recall loops.
- Open pull requests ready for review (never draft) via `$ship` with exact local validation commands recorded in the PR body. Watch running repository CI (`hv-watch-pr` or PR monitor) until mergeable — no base conflicts, no unresolved review threads, the repository's required checks green, its required approvals satisfied — or, if automated CI/PR review is quota-exhausted, disabled, or runner-starved, hand off immediately without stalling on the strength of local validation + `hv-review` proof (or report `status: blocked` with a concrete handoff).
- Agents own routine engineering sequencing, branch and stack ordering, and merge order unless the owner explicitly opts in. Merge, deploy, secrets, payments, DNS, and other reserved actions still require their own authorization in the current session, and then only when the repository's own required checks and approvals pass.
- Retire clean, pushed session-owned worktrees with `git worktree remove` and stop session-owned compose stacks (`services:down`) and trial server PIDs at handoff; leave dirty or concurrent sessions' worktrees untouched. Reserve `$disk-cleanup` for explicit storage reclamation.
- Strategy transparency: when strategizing or planning with the owner, never silently filter out options because of an inherited handbook note, budget default, or technical blocker — state the existing constraint in one line and present the unconstrained option alongside it.
- Preserve unrelated work. Never expose or retain secrets. Use repository Hindsight memory for durable, provenance-linked knowledge; do not store transient logs or duplicate canonical docs.
- Shared SOPs and portable skills come from `happyvertical/have-config`. Repositories choose their own technology and may add stricter local rules.

<!-- hv-managed-policy:end -->

## Repository purpose

This is the HappyVertical TypeScript SDK monorepo. Shared agent policy comes
from `happyvertical/have-config`; this repository owns SDK package APIs,
release metadata, documentation, and package-level architecture.

## Orientation

- Use the pinned Node and pnpm versions from `package.json`.
- Packages live under `packages/`; read the package README, metadata, and any
  nearest package guidance before changing its public API.
- Root and package `AGENT.md` files are generated distributable SDK knowledge,
  not instruction-precedence files; `AGENTS.md` remains canonical for agents.
- Treat `pnpm-lock.yaml`, workspace configuration, exports, generated docs,
  and changesets as repository-wide contracts.
- Do not edit published versions or tags manually. Follow the existing
  conventional-commit and changeset release flow.

## Validation

Install with `pnpm install --frozen-lockfile`. Run the narrowest affected
package checks first, then the relevant repository gates:

```bash
pnpm test:ci-scripts
pnpm agent:check
pnpm typecheck
pnpm lint
pnpm build
```

Use Turbo filters for focused package work (`--filter='...[origin/main]'` for
changed packages). Local Turbo defaults to concurrency 4; never export
`VITEST_MAX_WORKERS` globally, since it overrides the one-worker pin. See
`.github/CI.md`. Changes to workflow, release,
workspace, or shared package contracts require the broader checks represented
by the pull-request `Required CI` aggregator.

## Change boundaries

- Preserve package export compatibility unless the issue explicitly calls for
  a coordinated breaking change.
- Keep optional integrations isolated from core package import paths.
- Update affected package docs and metadata with behavior or API changes.
- Never publish, version, or merge by default; repository automation and human
  policy own those transitions.
