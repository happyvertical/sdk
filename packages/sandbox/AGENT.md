# @happyvertical/sandbox

<!-- BEGIN AGENT:GENERATED -->
## Purpose
Job-long sandbox contracts and an injectable Nomad Docker allocation backend.

## Package Map
- Package: `@happyvertical/sandbox`
- Hierarchy path: `@happyvertical/sdk > packages > sandbox`
- Workspace position: `24 of 35` local packages
- Internal dependencies: none
- Internal dependents: none
- Knowledge graph files: `AGENT.md`, `metadata.json`, `ecosystem-manifest.json`

## Build & Test
```bash
pnpm --filter @happyvertical/sandbox build
pnpm --filter @happyvertical/sandbox test
pnpm --filter @happyvertical/sandbox typecheck
pnpm --filter @happyvertical/sandbox clean
```

## Agent Correction Loops
- If Vite or TypeScript reports missing packages, run `pnpm install` at the repo root and rerun `pnpm --filter @happyvertical/sandbox build`.
- If tests or exports fail after API, type, or bundle changes, run `pnpm --filter @happyvertical/sandbox clean` followed by `pnpm --filter @happyvertical/sandbox build` and `pnpm --filter @happyvertical/sandbox test`.
- If failures span multiple packages or Turborepo ordering looks wrong, run `pnpm build` and `pnpm typecheck` from the repo root before retrying package-scoped commands.

## Ecosystem Relationships
- Provides: Job-long sandbox contracts and an injectable Nomad Docker allocation backend.
- Implements: none
- Requires: ws
- Stability: experimental (Marked as preview or experimental in package guidance.)
<!-- END AGENT:GENERATED -->


## Features

- Scoped allocation lifecycle with durable dispatch intent and reconciliation.
- Direct argv execution and long-lived non-TTY bidirectional process streams.
- Trusted host authorization, deployment profiles, and secure workspace helper contract.
- Concrete Node HTTP and WebSocket transport with host-owned ACL credential resolution and bounded authenticated origin access.

## Notes

Experimental: the host must compose a Nomad transport (concrete or custom), durable custody journal, authorization, and approved helper-enabled worker image. See README.md for limits and deployment requirements.
