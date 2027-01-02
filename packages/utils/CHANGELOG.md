# @happyvertical/utils

## 0.129.0

## 0.128.0

## 0.127.1

## 0.127.0

## 0.126.8

### Patch Changes

- SDK 0.126.7 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the SQLite open-transaction scaling and custody signature validation repairs. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/52768584535.

## 0.126.7

### Patch Changes

- ### Bug Fixes

  - recover occupied 0.126.7 through 0.126.8 (#1690) (release)
  - accept custody signatures that look like tokens (#1688) (secrets)
  - stop rescanning open SQLite transactions on every new promise (#1686) (sql)

## 0.126.6

### Patch Changes

- ### Features

  - add smrt-dual provider with decide and stereotax telemetry (#1682) (ai)

## 0.126.5

### Patch Changes

- ### Bug Fixes

  - open local SQLite paths on Windows (#1681) (sql)

## 0.126.4

### Patch Changes

- ### Features

  - run Matomo reports for a segment of visits (#1679) (analytics)

## 0.126.3

### Patch Changes

- ### Features

  - named Matomo channels, missing metrics and new reports (#1677) (analytics)

## 0.126.2

### Patch Changes

- ### Features

  - support secure SQLite inside an Android app's private directory (#1675) (sql)

## 0.126.1

### Patch Changes

- ### Bug Fixes

  - update ocr to 0.62.2 and pdf to 0.67.4 (#1673) (documents)

## 0.126.0

### Minor Changes

- ### Breaking Changes

  - harden input handling in sql, email, video, documents and other packages (#1671)

  ### Bug Fixes

  - harden input handling in sql, email, video, documents and other packages (#1671)

## 0.125.0

## 0.124.6

### Patch Changes

- ### Dependencies

  - update vulnerable dependencies across the SDK (#1664)

## 0.124.5

### Patch Changes

- ### Features

  - add scoped Nomad sandbox and host transport (#1655) (sandbox)

## 0.124.4

### Patch Changes

-

## 0.124.3

### Patch Changes

- ### Features

  - support bounded Ollama requests and native response schemas (#1645) (ai)

## 0.124.2

### Patch Changes

- ### Features

  - ship offline capability discovery (#1643) (sdk-mcp)

## 0.124.1

### Patch Changes

- ### Bug Fixes

  - keep the full Google API catalog out of SSR bundles (#1633) (files)

## 0.124.0

## 0.123.0

## 0.122.1

### Patch Changes

- ### Features

  - add explicit Responses transport (#1617) (ai)

## 0.122.0

## 0.121.0

## 0.120.1

### Patch Changes

- ### Bug Fixes

  - reconcile uncertain credential finalization (#1599) (secrets)

## 0.120.0

## 0.119.0

### Minor Changes

- ### Breaking Changes

  - refuse a client option on adapters that do not use one (#1590) (sql)

  ### Bug Fixes

  - refuse a client option on adapters that do not use one (#1590) (sql)

## 0.118.0

### Minor Changes

- ### Breaking Changes

  - mark transaction handles and describe handle roles (#1588) (sql)

  ### Features

  - mark transaction handles and describe handle roles (#1588) (sql)

## 0.117.0

### Minor Changes

- ### Breaking Changes

  - usage part identity, response usage parts and a usage capability flag (#1585) (ai)

  ### Features

  - usage part identity, response usage parts and a usage capability flag (#1585) (ai)

## 0.116.8

### Patch Changes

- ### Features

  - describe existing tables on the JSON adapter (#1575) (sql)

## 0.116.7

### Patch Changes

- ### Features

  - pinned session database() handle, destroy() and connection affinity claim (#1574) (sql)

## 0.116.6

## 0.116.5

## 0.116.4

## 0.116.3

## 0.116.2

## 0.116.1

## 0.116.0

## 0.115.1

### Patch Changes

- ### Features

  - read a QuickBooks invoice with linked payments and credits (#1548) (accounting)

## 0.115.0

## 0.114.1

### Patch Changes

- ### Features

  - QuickBooks reauth error, customer find-or-create, payment create (#1542) (accounting)

## 0.114.0

## 0.113.1

### Patch Changes

- ### Bug Fixes

  - Generate the PostgreSQL cache identity key on first use (#1533) (sql)

## 0.113.0

## 0.112.3

### Patch Changes

- ### Bug Fixes

  - accept ChatGPT plan event streams sent without a Content-Type (#1520) (ai)

## 0.112.2

### Patch Changes

- ### Features

  - read, profile and write workbooks; sql expressions and quoting (#1512) (spreadsheets)

## 0.112.1

### Patch Changes

- SDK 0.112.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve atomic conditional file create and the vault output-storage isolation fix. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/43118715535.

## 0.112.0

## 0.111.11

### Patch Changes

- ### Features

  - Add read-only GitHub organization repository listing (#1508) (repos)

## 0.111.10

### Patch Changes

- ### Features

  - function tools for the ChatGPT plan-usage provider (#1506) (ai)

## 0.111.9

### Patch Changes

- ### Bug Fixes

  - do not load provider SDKs when the package is imported (#1504) (ai)

## 0.111.8

### Patch Changes

- ### Features

  - win32 support for secureFile via a caller-supplied custody verifier (#1500) (sql)

## 0.111.7

### Patch Changes

- ### Features

  - add virtual key update/delete and project lookup (#1499) (ai)

## 0.111.6

### Patch Changes

- ### Features

  - add vault snapshot envelopes (#1492) (encryption)

## 0.111.5

### Patch Changes

- ### Bug Fixes

  - keep remote SQLite transactions on one stream (#1488) (sql)

## 0.111.4

### Patch Changes

- ### Features

  - Word and PowerPoint processors via Kreuzberg (#1486) (documents)

## 0.111.3

### Patch Changes

- ### Features

  - prompt caching, Claude effort, cost and cache usage, and a refusal signal (#1480) (ai)

## 0.111.2

### Patch Changes

- ### Bug Fixes

  - treat OpenAI gateway aliases as reasoning models (#1475) (ai)

## 0.111.1

### Patch Changes

- ### Features

  - support mandatory SMTP STARTTLS upgrades (#1473) (email)

## 0.111.0

### Minor Changes

- ### Breaking Changes

  - teamworks train: ai retry/reasoning, speech probe/errors/WAV (#1471) (ai,speech)

  ### Features

  - teamworks train: ai retry/reasoning, speech probe/errors/WAV (#1471) (ai,speech)

## 0.110.1

### Patch Changes

- ### Features

  - throw ComfyUIRequestError with status and parsed body (#1470) (comfyui)

## 0.110.0

## 0.109.0

## 0.108.0

## 0.107.0

## 0.106.1

## 0.106.0

## 0.105.12

## 0.105.11

## 0.105.10

## 0.105.9

## 0.105.8

## 0.105.7

## 0.105.6

## 0.105.5

### Patch Changes

- ### Features

  - add Stripe Connect webhooks, Standard onboarding and capabilities (#1427) (payments)

## 0.105.4

### Patch Changes

- ### Features

  - scope Stripe direct charges (#1411) (payments)

## 0.105.3

### Patch Changes

- ### Features

  - support Drive catalog discovery and bounded acquisition (#1423) (files)

## 0.105.2

### Patch Changes

- ### Features

  - support ordinary receivable mapping authority (#1421) (accounting)

## 0.105.1

### Patch Changes

- ### Bug Fixes

  - serialize every DuckDB statement on the shared connection (#1418) (sql)

## 0.105.0

## 0.104.1

### Patch Changes

- ### Features

  - add reconciled receivable transfers (#1415) (accounting)

## 0.104.0

## 0.103.7

### Patch Changes

- ### Features

  - support frozen taxes and credit memos (#1410) (accounting)

## 0.103.6

### Patch Changes

- ### Bug Fixes

  - stop pinning promises in SQLite transaction tracking (#1409) (sql)

## 0.103.5

### Patch Changes

- ### Features

  - add reusable OAuth authorization server (#1369) (auth)

## 0.103.4

### Patch Changes

- SDK 0.103.3 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the ChatGPT plan provider and empty Matomo daily-row repair. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/38118252085.

## 0.103.3

## 0.103.2

### Patch Changes

- ### Features

  - add reusable local ChatGPT sign-in sessions (#1397) (auth)

## 0.103.1

### Patch Changes

- SDK 0.103.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the DuckDB upsert conflict-key repair for referenced parent rows. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37977913268.

## 0.103.0

## 0.102.7

## 0.102.6

## 0.102.5

### Patch Changes

- ### Features

  - browser-safe ./query subpath; on-device speech VAD + half-duplex (#1366) (sql,speech)

## 0.102.4

### Patch Changes

- ### Bug Fixes

  - preserve UID retrieval and POP3 reply provenance (#1380) (email)

## 0.102.3

### Patch Changes

- ### Features

  - PGlite backend for browser and serverless Node databases (#1362) (sql)

## 0.102.2

### Patch Changes

- ### Features

  - in-browser WebLLM chat provider under @happyvertical/ai/local (#1361) (ai)

## 0.102.1

### Patch Changes

- ### Bug Fixes

  - emit NodeNext-compatible SDK declarations (#1357) (config)

## 0.102.0

## 0.101.3

### Patch Changes

- SDK 0.101.2 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37264164839.

## 0.101.2

## 0.101.1

### Patch Changes

- SDK 0.101.0 was partially published and never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37237977423.

## 0.101.0

## 0.100.3

### Patch Changes

- ### Bug Fixes

  - send Stalwart DKIM algorithm (#1334) (directory)

## 0.100.2

### Patch Changes

- ### Features

  - add bounded RFC5545 parser (#1331) (icalendar)

## 0.100.1

### Patch Changes

- ### Bug Fixes

  - map Stalwart error envelopes (#1329) (directory)

## 0.100.0

## 0.99.1

### Patch Changes

- ### Bug Fixes

  - make QuickBooks invoice retries request-ID safe (#1324) (accounting)

## 0.99.0

## 0.98.0

## 0.96.1

## 0.96.0

## 0.95.0

## 0.94.1

### Patch Changes

- ### Features

  - add TypeSafe typed decisions (#1286) (ai)

## 0.94.0

## 0.93.0

## 0.92.0

## 0.91.0

## 0.90.0

## 0.89.12

### Patch Changes

- ### Bug Fixes

  - fail publish when the version already exists on npm with different content (#1261) (release)

## 0.89.11

## 0.89.10

### Patch Changes

- 7bb953e: Cut cold-start import cost. `@happyvertical/utils` now imports `date-fns` by subpath instead of the barrel, which linked ~300 modules (~330 ms) on every fresh Node process for every package that depends on utils. `@happyvertical/email` loads `googleapis` on first Gmail connect instead of at module scope (~215 ms).

## 0.89.9

### Patch Changes

- ### Bug Fixes

  - honor PostgreSQL schema metadata (#1248) (sql)

## 0.89.8

## 0.89.7

## 0.89.6

## 0.89.5

## 0.89.4

### Patch Changes

- ### Features

  - add trusted-parent local SQLite acquisition (#1212) (sql)

## 0.89.3

## 0.89.2

### Patch Changes

- ### Bug Fixes

  - quote PostgreSQL upsert columns (#1218) (sql)

## 0.89.1

## 0.89.0

## 0.88.2

### Patch Changes

- 596e262: Expose sanitized database driver diagnostics through `DatabaseError` messages,
  native causes, and JSON serialization while redacting SQL statements, bound
  values, and credential-shaped details.

## 0.88.1

## 0.88.0

## 0.87.0

## 0.86.4

### Patch Changes

- 7515331: Make environment-backed configuration and universal temporary-directory helpers safe when imported in browsers without a Node.js `process` global.

## 0.86.3

### Patch Changes

- ### Bug Fixes

  - make connection caching credential safe (#1194) (sql)

## 0.86.2

### Patch Changes

- ### Bug Fixes

  - repair canonical agent policy drift (#1196) (ci)

## 0.86.1

### Patch Changes

- ### Bug Fixes

  - serialize sibling nested savepoints (#1191) (sql)

## 0.86.0

## 0.85.5

### Patch Changes

- ### Features

  - add async video-generation jobs across providers (#1182) (ai)

## 0.85.4

### Patch Changes

- ### Bug Fixes

  - resolve @happyvertical/pdf to 0.65.9 for pre-AVX2 safety (#1184) (deps)

## 0.85.3

### Patch Changes

- ### Bug Fixes

  - sync generation-21 agent policy kernel (#1174) (ci)

## 0.85.2

### Patch Changes

- ### Bug Fixes

  - stop a second merge to main cancelling an in-flight publish (#1177) (ci)

## 0.85.1

### Patch Changes

- ### Bug Fixes

  - await cache directory creation before the first file write (#1170) (cache)

## 0.85.0

## 0.84.0

## 0.83.0

## 0.82.0

## 0.81.0

## 0.80.6

## 0.80.5

## 0.80.4

## 0.80.3

### Patch Changes

- ### Bug Fixes

  - migrate generation 5 lifecycle (#1105)

## 0.80.2

## 0.80.1

## 0.80.0

## 0.79.0

## 0.78.3

## 0.78.2

## 0.78.1

### Patch Changes

- ### Bug Fixes

  - share Vitest config with package tests (#1081) (ci)

## 0.78.0

## 0.77.0

## 0.76.2

## 0.76.1

## 0.76.0

## 0.75.0

## 0.74.11

### Patch Changes

- ### Bug Fixes

  - verify public npm release installs (#1056)

## 0.74.10

### Patch Changes

- ### Features

  - add aggregate query builder (#1054) (sql)

## 0.74.9

## 0.74.8

### Patch Changes

- ### Bug Fixes

  - publish sdk packages to public npm

## 0.74.7

### Patch Changes

- ### Features

  - add updateSite admin capability for partial site updates (#1045) (analytics)

## 0.74.6

### Patch Changes

- ### Bug Fixes

  - bind MatomoAdmin capability methods so detached calls keep their instance (#1044) (analytics)

## 0.74.5

### Patch Changes

- ### Features

  - add acquireSession() for pinned-connection session locks (sql)

  ### Bug Fixes

  - roll back before unlock in session release; pin test cleanup (sql)

## 0.74.4

### Patch Changes

- ### Features

  - implement stripe provider (accounting)

## 0.74.3

### Patch Changes

- ### Features

  - db ops tooling primitives (sql,files,utils)

  ### Bug Fixes

  - redact full URL in doctor non-postgres guard (sql)
  - codex round-6 — gate onRestore on files.exported + un-scrub PGUSER (sql)
  - preserve empty flag values (utils)
  - round-5 IPv6 PGHOST + redact DAG-share handling (sql,files)
  - preserve inherited libpq auth env (sql)
  - regression + 6 fixes from round-4 multi-agent review (sql,files,utils)
  - harden backup dir race and doctor count handling (sql)
  - close 3 P1 safety gaps + 3 hardening fixes on db-ops tooling (sql)
  - harden db ops tooling (sql,utils)

## 0.74.2

### Patch Changes

- ### Features

  - add optional SQLite native capabilities (sql)

## 0.74.1

### Patch Changes

- ### Features

  - add payments package

## 0.74.0

## 0.73.4

### Patch Changes

- ### Bug Fixes

  - extract animated webp frames individually (video)

## 0.73.3

### Patch Changes

- ### Features

  - add Garrula publishing primitives (social)

  ### Bug Fixes

  - address copilot review feedback (social)
  - address publishing review feedback (social)
  - tighten publishing adapter edges (social)

## 0.73.2

### Patch Changes

- ### Features

  - add standardized historical providers (weather)

  ### Bug Fixes

  - address copilot review feedback
  - address remaining review threads (weather)
  - address historical provider review (weather)
  - parse timezone-aware open-meteo history (weather)
  - keep local writes under configured base path (files)

## 0.73.1

### Patch Changes

- ### Features

  - add extensible media bundle inspection (video)

  ### Bug Fixes

  - address media bundle review feedback (video)

## 0.73.0

## 0.72.3

### Patch Changes

- ### Bug Fixes

  - address copilot review feedback (sql)
  - address raw query review fixes (sql)

## 0.72.2

## 0.72.1

### Patch Changes

- ### Bug Fixes

  - handle array params in raw queries (sql)
  - preserve postgres raw query operators (sql)

## 0.72.0

## 0.71.34

### Patch Changes

- ### Features

  - add Matomo provider with admin (sites, users, access, tokens) (analytics)
  - add AnalyticsAdminInterface for tenant provisioning (analytics)

  ### Bug Fixes

  - address Copilot review feedback on Matomo provider (analytics)
  - drop misleading setDoNotTrack mapping for Matomo anonymizeIp (analytics)

## 0.71.33

### Patch Changes

- ### Features

  - add gateway admin provisioning (ai)

  ### Bug Fixes

  - resolve gateway admin precedence and harden URL/header handling (ai)

## 0.71.32

### Patch Changes

- ### Bug Fixes

  - use smrt package manager metadata (ci)

## 0.71.31

### Patch Changes

- ### Features

  - sync smrt after sdk releases (ci)

## 0.71.30

### Patch Changes

- ### Bug Fixes

  - validate workspace version consistency (ci)

## 0.71.29

### Patch Changes

- ### Bug Fixes

  - add renovate integration branch (ci)

## 0.71.28

### Patch Changes

- ### Bug Fixes

  - remove release sync PR fallback (ci)

## 0.71.27

### Patch Changes

- ### Bug Fixes

  - skip release commit retriggers (ci)

## 0.71.26

### Patch Changes

- ### Bug Fixes

  - avoid label-only PR reruns (ci)
  - simplify primary workflows (ci)

  ### Dependencies

  - update @openpgp/web-stream-tools to ^0.3.1 (#1002)

## 0.71.25

### Patch Changes

- ### Dependencies

  - update bullmq to v5.76.0 (#999)

## 0.71.24

## 0.71.23

### Patch Changes

- ### Bug Fixes

  - publish merged sync versions (release)

## 0.71.22

## 0.71.20

## 0.71.19

### Patch Changes

- ### Bug Fixes

  - publish context bins and validate artifacts (ci)

## 0.71.18

## 0.71.17

### Patch Changes

- ### Features

  - migrate agent context to AGENT.md (#902) (config)
  - add onUsage callback and usageTags for usage tracking (#898) (ai)

  ### Bug Fixes

  - harden squash-merge release detection (#905) (ci)
  - repair GA4 property discovery (analytics)
  - bound GA4 hydration requests (analytics)
  - unblock documentation builds (#899)

## 0.71.16

### Patch Changes

- ### Features

  - bootstrap .agents configuration for core packages (#878) (config)

## 0.71.15

### Patch Changes

- ### Dependencies

  - update @happyvertical/ocr to ^0.60.24 (#895)

## 0.71.14

### Patch Changes

- ### Dependencies

  - update @happyvertical/pdf to ^0.62.13 (#894)

## 0.71.13

### Patch Changes

- ### Dependencies

  - update @happyvertical/ocr to ^0.60.23 (#893)

## 0.71.12

### Patch Changes

- ### Dependencies

  - update pg to ^8.20.0 (#892)

## 0.71.11

### Patch Changes

- ### Dependencies

  - update openai to v6.27.0 (#891)

## 0.71.10

### Patch Changes

- ### Dependencies

  - update @biomejs/biome to v2.4.6 (#890)

## 0.71.9

### Patch Changes

- ### Dependencies

  - update @google/genai to v1.44.0 (#887)

## 0.71.8

### Patch Changes

- ### Dependencies

  - update turbo to v2.8.14 (#885)

## 0.71.7

### Patch Changes

- ### Dependencies

  - update @happyvertical/ocr to ^0.60.21 (#884)

## 0.71.6

### Patch Changes

- ### Dependencies

  - update @changesets/cli to v2.30.0 (#886)

## 0.71.5

### Patch Changes

- ### Dependencies

  - update actions/upload-artifact action to v7 (#881)

## 0.71.4

### Patch Changes

- ### Dependencies

  - update @happyvertical/pdf to ^0.62.11 (#880)

## 0.71.3

### Patch Changes

- ### Dependencies

  - update @biomejs/biome to v2.4.5 (#879)

## 0.71.2

### Patch Changes

- 8202b19: Add CLAUDE.md agentic instructions and fix stale scope references in package documentation

## 0.71.1

### Patch Changes

- ### Dependencies

  - update actions/download-artifact action to v8 (#842)

## 0.71.0

## 0.70.7

### Patch Changes

- ### Dependencies

  - update PostgreSQL (#841)

## 0.70.6

### Patch Changes

- ### Dependencies

  - update openai to v6.25.0 (#840)

## 0.70.5

### Patch Changes

- ### Dependencies

  - update turbo to v2.8.12 (#839)

## 0.70.4

### Patch Changes

- ### Dependencies

  - update @google/genai to v1.43.0 (#835)

## 0.70.3

### Patch Changes

- ### Dependencies

  - update @biomejs/biome to v2.4.4 (#834)

## 0.70.2

### Patch Changes

- ### Dependencies

  - update TypeDoc (#833)

## 0.70.1

### Patch Changes

- ### Dependencies

  - Lock file maintenance (#822)

## 0.70.0

## 0.69.9

### Patch Changes

- ### Features

  - Kanidm API token auth + credential reset intents (#831) (directory)

## 0.69.8

### Patch Changes

- ### Dependencies

  - update all dependencies (#829)

## 0.69.7

### Patch Changes

- ### Features

  - lazy schemas — adapters resolve only when needed (#828) (sql)

## 0.69.6

### Patch Changes

- ### Dependencies

  - update @anthropic-ai/sdk to v0.78.0 (#826)

## 0.69.5

### Patch Changes

- ### Dependencies

  - update PostgreSQL (#825)

## 0.69.4

### Patch Changes

- ### Dependencies

  - update @happyvertical/pdf to ^0.62.6 (#823)

## 0.69.3

### Patch Changes

- ### Dependencies

  - update @happyvertical/spider to ^0.60.9 (#824)

## 0.69.2

### Patch Changes

- ### Features

  - add Sentry/GlitchTip signal adapter (#821) (logger)

## 0.69.1

### Patch Changes

- ### Features

  - add pgvector support to PostgreSQL adapter (#820) (sql)

## 0.69.0

## 0.68.13

### Patch Changes

- ### Features

  - add unified multi-channel messaging package (#816) (messages)

## 0.68.12

### Patch Changes

- ### Bug Fixes

  - add GitHub Packages auth and remove invalid input from Claude workflow (#815) (ci)

## 0.68.11

### Patch Changes

- ### Bug Fixes

  - use correct allowedTools format for Claude Code action (#814) (ci)

## 0.68.10

### Patch Changes

- ### Bug Fixes

  - filter all bot senders from Claude Code workflow (#813) (ci)

## 0.68.9

### Patch Changes

- ### Bug Fixes

  - add missing packages:read permission and fix script injection in label handler (#812) (ci)

## 0.68.8

### Patch Changes

- ### Bug Fixes

  - resolve pnpm/action-setup version conflict with packageManager (#811) (ci)

## 0.68.7

### Patch Changes

- ### Dependencies

  - bump external package catalog versions (#810)

## 0.68.6

### Patch Changes

- ### Bug Fixes

  - handle multi-line commit bodies in auto-changeset (#809) (ci)

## 0.68.5

### Patch Changes

- ### Bug Fixes

  - make buildWhere TIMESTAMP CAST adapter-aware (#806) (sql)

## 0.68.4

### Patch Changes

- ### Bug Fixes

  - remove explicit pnpm version from claude.yml (#805) (ci)

## 0.68.3

### Patch Changes

- ### Bug Fixes

  - add connection caching to PostgreSQL adapter (#803) (sql)

## 0.68.2

### Patch Changes

- ### Features

  - add convertWebpToMp4 to VideoProcessor (#802) (video)

## 0.68.1

## 0.68.0

## 0.67.9

### Patch Changes

- ### Features

  - add basic auth support to client (#796) (comfyui)

## 0.67.8

### Patch Changes

- ### Bug Fixes

  - execute CREATE INDEX statements in PostgreSQL syncSchema (#794) (sql)

## 0.67.7

### Patch Changes

- ### Bug Fixes

  - handle quoted identifiers in PostgreSQL syncSchema (#792) (sql)

## 0.67.6

### Patch Changes

- ### Features

  - add TTS support and new packages for video production (#787)

## 0.67.5

## 0.67.4

### Patch Changes

- db40a0a: Fix TypeScript errors from @types/node v25 stricter type checking

  - analytics/ga4.ts: Use non-null assertions for adminClient/dataClient after ensureClients()
  - utils/parse-args.ts: Cast options to Record<string, unknown> for number value post-processing
  - sql/postgres.ts: Add type annotation to reduce() for batch insert values

## 0.67.3

### Patch Changes

- ### Features

  - add @happyvertical/json package with Rust SIMD acceleration (#773) (json)

## 0.67.2

### Patch Changes

- ### Bug Fixes

  - add constructors to image adapters to accept options (#772)

## 0.67.1

### Patch Changes

- ### Bug Fixes

  - prevent bot comments from triggering Claude workflow (#769)

## 0.67.0

### Minor Changes

- 9fef9e5: Add Claude Code context installation CLI for each package

  Each SDK package now ships with Claude Code context files that can be installed into downstream projects:

  - **CLI command**: Run `npx have-{pkgname}-context` (e.g., `npx have-ai-context`)
  - **CLAUDE.md**: Full documentation for AI-assisted development
  - **.claude-meta.json**: Concise metadata with key exports, patterns, and pitfalls

  Files are installed to the downstream project's `.claude/` directory as `have-{pkgname}.md` and `have-{pkgname}.meta.json`.

## 0.66.11

### Patch Changes

- ### Bug Fixes

  - pin @types/node to 24.10.9 for Node 24 LTS compatibility (#760)

## 0.66.10

### Patch Changes

- ### Bug Fixes

  - convert ? placeholders to $1 style for postgres (#725) (sql)

## 0.66.9

## 0.66.8

### Patch Changes

- ### Features

  - add @happyvertical/secrets package for envelope encryption (#753) (deps)

## 0.66.7

### Patch Changes

- ### Features

  - add @happyvertical/jobs package for background job processing (#748) (smrt)

## 0.66.6

### Patch Changes

- ### Features

  - add browser-safe entry point (#743) (utils)

## 0.66.5

### Patch Changes

- ### Features

  - add browser-safe entry point (#742) (utils)

## 0.66.4

### Patch Changes

- ### Bug Fixes

  - capture pg error details (code, detail, hint, severity) (sql)

## 0.66.3

### Patch Changes

- ### Bug Fixes

  - include original error in postgres table creation error message (sql)

## 0.66.2

### Patch Changes

- ### Features

  - add issue checkup workflow (#734) (ci)

## 0.66.1

### Patch Changes

- ### Features

  - integrate Claude Code Action via org workflows (#733)

## 0.66.0

## 0.65.1

### Patch Changes

- ### Features

  - add Google and GitHub OAuth providers (#717) (auth)

## 0.65.0

## 0.64.0

## 0.63.0

### Minor Changes

- 8c28ddc: Add `number` type support to CLI `OptionConfig`.

  Previously `OptionConfig.type` only supported `'string' | 'boolean'`. Now it supports `'number'` as well:

  ```typescript
  const command = {
    name: "search",
    options: {
      limit: { type: "number", description: "Max results", default: 50 },
      threshold: { type: "number", description: "Match threshold", short: "t" },
    },
  };

  // Handler receives actual numbers, not strings
  const result = parseCliArgs(
    ["search", "--limit=100", "-t", "0.75"],
    [command]
  );
  console.log(result.options.limit); // 100 (number)
  console.log(result.options.threshold); // 0.75 (number)
  ```

  Features:

  - Automatic conversion from string to number after parsing
  - Supports integers, decimals, negative numbers, and scientific notation
  - Validates that values are valid numbers (throws error for invalid values like `--limit=abc`)
  - Empty string values are treated as invalid (throws error for `--limit=`)
  - Default values work correctly with number types

## 0.62.0

## 0.61.4

### Patch Changes

- ### Bug Fixes

  - use flex instead of inline-flex for Satori compatibility (images)

## 0.61.3

### Patch Changes

- ### Bug Fixes

  - use WOFF format for Google Fonts (Satori compatibility) (images)

## 0.61.2

### Patch Changes

- ### Features

  - add @happyvertical/images package for image processing (#703) (images)

## 0.61.1

### Patch Changes

- ### Features

  - add image description, embedding, and generation methods (#702) (ai)

## 0.61.0

## 0.60.9

### Patch Changes

- ### Bug Fixes

  - cast Date parameters to TIMESTAMP for DuckDB (#698) (sql)

## 0.60.8

## 0.60.7

### Patch Changes

- ### Bug Fixes

  - handle JSON objects/arrays in insertRecordsWithCast (sql)

## 0.60.6

## 0.60.5

## 0.60.4

### Patch Changes

- ### Bug Fixes

  - make changeset publish idempotent for existing tags (#673) (ci)

## 0.60.3

### Patch Changes

- ### Bug Fixes

  - add NODE_AUTH_TOKEN to setup-environment action (ci)

## 0.60.2

### Patch Changes

- ### Bug Fixes

  - remove undeclared GH_TOKEN from on-merge-main workflow (ci)

## 0.60.1

## 0.60.0

## 0.59.6

### Patch Changes

- ### Bug Fixes

  - resolve workflow failures and warnings (ci)

## 0.59.5

### Patch Changes

- ### Bug Fixes

  - enable cross-table queries in JSON adapter with eager loading (#540) (sql)

## 0.59.4

### Patch Changes

- ### Features

  - add dependency graph generation with SKILL_TREE.md (#538)

## 0.59.3

### Patch Changes

- ### Features

  - add 2D array support for OR/AND compound filters (#537) (sql)

## 0.59.2

### Patch Changes

- ### Features

  - add message() method and GitHub template fetching (#534) (ai,repos)

## 0.59.1

### Patch Changes

- ### Features

  - add message() method to AIInterface for simpler single-turn interactions (#532) (ai)

## 0.59.0

## 0.57.1

### Patch Changes

- ### Features

  - add S3 cache provider for CI persistence (#526) (cache,spider)

## 0.57.0

### Minor Changes

- ### Breaking Changes

  - remove automatic schema inference from JSON files (#523) (sql)

  ### Bug Fixes

  - remove automatic schema inference from JSON files (#523) (sql)

## 0.56.18

### Patch Changes

- ### Bug Fixes

  - use schema.fields for STI column validation in JSON adapter (#520) (sql)

## 0.56.17

### Patch Changes

- ### Bug Fixes

  - use schema.columns for STI field validation in JSON adapter (#517) (sql)

## 0.56.16

## 0.56.15

### Patch Changes

- ### Bug Fixes

  - quote table names consistently in JSON adapter operations (#510) (sql)

## 0.56.14

### Patch Changes

- ### Bug Fixes

  - validate changeset:auto during PR check instead of just checking commits (#505) (ci)

## 0.56.13

### Patch Changes

- ### Bug Fixes

  - implement Gemini audit recommendations for workflows (#503) (ci)

## 0.56.12

### Patch Changes

- ### Bug Fixes

  - declare required secrets in workflow_call for publish.yml (ci)

## 0.56.11

### Patch Changes

- ### Features

  - add workflow validation to PR checks (#499) (ci)

## 0.56.10

### Patch Changes

- ### Bug Fixes

  - use GH_TOKEN organization secret for cascade job (#500) (ci)

## 0.56.9

### Patch Changes

- ### Bug Fixes

  - use GitHub App token for cross-repo dispatch (#498) (ci)

## 0.56.8

### Patch Changes

- ### Bug Fixes

  - resolve YAML syntax error in release workflow (#497) (ci)

## 0.56.7

### Patch Changes

- ### Bug Fixes

  - resolve YAML syntax error in release workflow (#496) (ci)

## 0.56.6

### Patch Changes

- ### Bug Fixes

  - use real package name instead of glob in auto-changesets (#492) (ci)

## 0.56.5

## 0.56.4

## 0.56.3

## 0.56.2

## 0.56.1

## 0.56.0

### Patch Changes

- c1b1111: Enable fixed versioning for all @happyvertical packages

  All packages in the SDK monorepo now share the same version number. This simplifies version management and makes it easier to understand which packages work together.

  **Changes:**

  - Updated `.changeset/config.json` to enable fixed versioning for all `@happyvertical/*` packages
  - All packages will now be bumped together to the same version
  - Future changesets will automatically synchronize versions across all packages

  **Migration:**

  - All packages will be synchronized to the same version on the next release
  - The root `package.json` version will be kept in sync with all packages

## 0.55.4

### Patch Changes

- dc9c86d: chore: update all dependencies to latest versions

  Updated all dependencies across the monorepo to their latest versions:

  - vite: 5.4.x/6.x/7.1.x → 7.2.2
  - vitest: 2.1.9/3.2.4 → 4.0.8
  - happy-dom: 18.0.1 → 20.0.10 (fixes CVE-2025-61927, CVE-2025-62410)
  - vite-plugin-dts: 3.9.x/4.3.x → 4.5.4
  - @biomejs/biome: 1.9.4/2.3.3 → 2.3.4
  - turbo: 2.3.3/2.5.x → 2.6.0
  - typescript: 5.7.x → 5.9.3
  - And 30+ other dependencies

  Also fixed test and typecheck failures in logger package:

  - Added `vi.clearAllMocks()` to clear mock spy history between tests
  - Added `skipLibCheck: true` to prevent checking problematic node_modules types

  Also skipped browser-based integration tests in spider package when running in CI:

  - CrawleeAdapter tests (Playwright browser automation)
  - TreeScraper tests (browser-based web scraping)
  - Tests pass locally but fail in CI environment

  Closes #387, #396, #397

## 0.55.3

### Patch Changes

- 849eb94: Add test export to trigger version bump and dependency cascade workflow

## 0.55.0

### Minor Changes

- 5ef824c: Auto-generated changeset from conventional commits:

  fix: simplify auto-changeset workflow - remove dependency installation
  fix: remove pnpm version from workflow to use packageManager field
  Merge pull request #346 from happyvertical/claude-auto-fix-fix/add-package-tagformat-18985806972
  Merge pull request #345 from happyvertical/claude-auto-fix-fix/add-package-tagformat-18985694712
  fix(deps): update pnpm-lock.yaml to remove semantic-release dependencies
  fix(deps): update pnpm-lock.yaml to remove semantic-release dependencies
  feat: add auto-changeset workflow for automatic version bumps
  fix: replace semantic-release with changesets for predictable versioning
