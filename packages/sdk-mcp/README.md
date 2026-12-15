# @happyvertical/sdk-mcp

MCP server for the HAVE SDK that routes developer queries to package documentation. It scans each package's `AGENT.md` file at startup, builds a keyword-indexed registry, and exposes `ask` (AI-powered Q&A), `list-packages`, `get-docs`, offline `lookup-capabilities`, and `review-reuse`.

## Installation

```bash
pnpm install @happyvertical/sdk-mcp
```

> Released to npm.happyvertical.com and mirrored to public npm, which can lag; see the root README's installation notes for the `@happyvertical:registry` line. Public npm needs no scoped registry configuration.

## Usage

### As an MCP Server

The package provides a stdio-based MCP server. Run it directly:

```bash
npx sdk-mcp
```

Or configure it in your MCP client (e.g., Claude Desktop) to launch as a subprocess.

### Claude Code Context CLI

Copy AGENT.md and metadata into your project's `.claude/` directory for AI-assisted development:

```bash
npx have-sdk-mcp-context
```

### Environment Variables

The `ask` tool requires an AI provider. Set one of:

- `HAVE_AI_API_KEY` — Fallback API key for any provider
- `HAVE_AI_TYPE` — Provider type (`openai`, `anthropic`, `gemini`)
- `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`

The `list-packages` and `get-docs` tools work without AI configuration.

## MCP Tools

### ask

Ask a question about the SDK. Routes to relevant packages via keyword matching and synthesizes a response using AI (top 3 matches).

```json
{
  "query": "How do I send an email with an attachment?",
  "packages": ["email", "messages"]
}
```

- `query` (required) — The question to ask
- `packages` (optional) — Explicit package names to consult instead of auto-routing

### lookup-capabilities

Pass a query such as `{"query":"can the SDK read xlsx?"}` to resolve a public
SDK binding from the bundled release catalog. A match includes the package,
public import path, exported symbol, and evidence from the release's source
revision. The result describes the SDK catalog. Check the application's
installed dependencies and tool permissions separately.

### review-reuse

Pass `{"directory":"./src"}` to look for SDK imports and potential duplicates
in local JavaScript and TypeScript files. Each finding identifies a file and
line, its signal, and a released SDK binding to evaluate. Signals reflect
static evidence and can need human judgment. The tool reports incomplete
scans explicitly and requires no AI setup.

The same scan is available as `reviewReuse(directory, catalog.capabilities)`
from `@happyvertical/sdk-mcp/review-reuse`.

### list-packages

List all discovered SDK packages with descriptions and keywords. No parameters.

### get-docs

Get the full AGENT.md content for a specific package.

```json
{
  "packageName": "ai"
}
```

## Capability catalog

Read the catalog with a JSON import in Node.js 24 or resolve
`@happyvertical/sdk-mcp/capability-catalog.json` as a package export and read it
as data. The JSON can be copied into consumer tests.

```js
import catalog from '@happyvertical/sdk-mcp/capability-catalog.json' with { type: 'json' };
import { lookupCapabilities } from '@happyvertical/sdk-mcp/capability-catalog';

const result = lookupCapabilities('read xlsx');
```

Schema v1 includes the catalog producer's version and source revision, an
inventory of publishable SDK workspace packages and Node import export keys,
and a partial set of verified intent bindings. Explicit package-scoped
absences use the `verifiedAbsences` list. Other unmatched intents return
`unknown` with a `partial-coverage` diagnostic. The reader also reports
missing, incomplete, corrupt and unsupported inputs. Each package row has its own version.

A binding names a module export. A `member` with `awaited-factory-result`
selects a method on the awaited result of calling the export.
`class-instance` selects an instance method on an exported class. The digest
is SHA-256 of the compact UTF-8 JSON payload with `digest` removed and object
keys recursively sorted. Arrays preserve their published order.

Add curated intents in the owning package's `capabilities.json` and refresh
the ecosystem manifest with `pnpm agent:sync`. The root `pnpm build` verifies
the bindings against built package declarations before writing the release
catalog. Run `pnpm test:capability-packed` after the root build to verify the npm
export and bindings from packed package files in a clean consumer.

## How It Works

1. **Registry** — On first call, scans `packages/*/AGENT.md` and builds a `Map<string, PackageMetadata>` keyed by package name. Each entry includes the description (extracted from AGENT.md), keywords (from a static mapping in `registry.ts`), and the full documentation content.

2. **Routing** — Splits the user query into tokens and scores each package by keyword overlap (exact match = 10 pts, partial = 5 pts, name bonus = 15 pts). Packages below a minimum score threshold are excluded.

3. **Synthesis** — The `ask` tool loads AGENT.md for the top 3 matched packages, builds a system prompt with that context, and calls `@happyvertical/ai` to generate a response.

## Adding a New Package

1. Create an `AGENT.md` in the new package directory
2. Add a keyword entry in `src/registry.ts` (`PACKAGE_KEYWORDS`)
3. Rebuild: `pnpm run build`

The package will be discovered automatically on the next server startup.

## API

### Registry (`registry.ts`)

| Export | Description |
|--------|-------------|
| `PackageMetadata` | Interface: `name`, `path`, `description`, `claudeMd`, `keywords` |
| `PACKAGE_KEYWORDS` | Static keyword-to-package mapping used for routing |
| `buildPackageRegistry()` | Scans packages directory and returns cached `Map<string, PackageMetadata>` |
| `getPackage(name)` | Get metadata for a single package |
| `getAllPackages()` | Get all package metadata as an array |
| `getPackageDocs(name)` | Get raw AGENT.md content for a package |
| `clearCache()` | Clear the in-memory registry cache |

### Router (`router.ts`)

| Export | Description |
|--------|-------------|
| `PackageMatch` | Interface: `package`, `score`, `matchedKeywords` |
| `routeQuery(query, minScore?)` | Score and rank packages against a query string |
| `getPackagesByNames(names)` | Look up packages by explicit name list |
| `getTopPackages(query, limit?)` | Shorthand for `routeQuery` + slice |

### Tools (`tools/`)

| Export | Description |
|--------|-------------|
| `ask(input)` | AI-powered Q&A tool |
| `listPackages()` | List all packages |
| `getDocs(packageName)` | Get package documentation |

## Dependencies

- `@happyvertical/ai` — AI provider for the `ask` tool
- `@modelcontextprotocol/sdk` — MCP protocol implementation

## Development

```bash
pnpm run build       # Build
pnpm test            # Run tests
pnpm run dev         # Watch mode (build + test)
```

## License

MIT
