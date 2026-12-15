#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  lookupCapabilities,
  readCapabilityCatalog,
} from './capability-catalog.js';
import { type AskInput, ask } from './tools/ask.js';
import { getDocs } from './tools/get-docs.js';
import { listPackages } from './tools/list-packages.js';

/**
 * SDK MCP Server
 * Routes developer queries to appropriate package experts using AGENT.md files
 */
class SDKMCPServer {
  private server: Server;

  constructor() {
    this.server = new Server(
      {
        name: 'happyvertical-sdk-mcp',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    this.setupToolHandlers();
    this.setupErrorHandling();
  }

  private setupToolHandlers() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'ask',
          description:
            'Ask a question about the HAVE SDK. Automatically routes your query to relevant package experts (AGENT.md files) and synthesizes a response using AI.',
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Your question about SDK usage or capabilities',
              },
              packages: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Optional: Specific packages to consult (e.g., ["ai", "sql"])',
              },
            },
            required: ['query'],
          },
        },
        {
          name: 'lookup-capabilities',
          description:
            'Find public SDK capabilities by intent in the bundled release catalog. Runs offline without a provider key.',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
        {
          name: 'review-reuse',
          description:
            'Scan a local project for existing SDK imports and possible duplicates of released SDK capabilities. Runs offline.',
          inputSchema: {
            type: 'object',
            properties: { directory: { type: 'string' } },
            required: ['directory'],
          },
        },
        {
          name: 'list-packages',
          description:
            'List all available SDK packages with their descriptions and keywords',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'get-docs',
          description:
            'Get the full AGENT.md documentation for a specific package',
          inputSchema: {
            type: 'object',
            properties: {
              packageName: {
                type: 'string',
                description:
                  'Name of the package (e.g., "ai", "sql", "spider")',
              },
            },
            required: ['packageName'],
          },
        },
      ],
    }));

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        switch (request.params.name) {
          case 'ask': {
            const input = (request.params.arguments ??
              {}) as unknown as AskInput;
            return await ask(input);
          }

          case 'lookup-capabilities': {
            const query = request.params.arguments?.query;
            if (typeof query !== 'string' || !query.trim()) {
              throw new Error('lookup-capabilities requires a non-empty query');
            }
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(lookupCapabilities(query)),
                },
              ],
            };
          }

          case 'review-reuse': {
            const directory = request.params.arguments?.directory;
            if (typeof directory !== 'string' || !directory.trim()) {
              throw new Error('review-reuse requires a non-empty directory');
            }
            const input = readCapabilityCatalog();
            const result = input.catalog
              ? {
                  ...(await (
                    await import('./review-reuse.js')
                  ).reviewReuse(directory, input.catalog.capabilities)),
                  release: input.catalog.release,
                  digest: input.catalog.digest,
                  coverage: input.catalog.coverage,
                }
              : { status: 'incomplete', diagnostic: input.diagnostic };
            return {
              content: [{ type: 'text', text: JSON.stringify(result) }],
            };
          }

          case 'list-packages': {
            return await listPackages();
          }

          case 'get-docs': {
            const args = (request.params.arguments ?? {}) as unknown as {
              packageName: string;
            };
            return await getDocs(args.packageName);
          }

          default:
            throw new Error(`Unknown tool: ${request.params.name}`);
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error executing tool: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  private setupErrorHandling() {
    this.server.onerror = (error) => {
      console.error('[MCP Error]', error);
    };

    process.on('SIGINT', async () => {
      await this.server.close();
      process.exit(0);
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('HappyVertical SDK MCP Server running on stdio');
  }
}

// Start server
const server = new SDKMCPServer();
server.run().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});

/** @internal */
export const PACKAGE_VERSION_INITIALIZED = true;
