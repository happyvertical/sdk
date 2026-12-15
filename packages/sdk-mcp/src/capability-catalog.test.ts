import { describe, expect, test } from 'vitest';
import { lookupCapabilities } from './capability-catalog.js';
import {
  type CatalogPayload,
  catalogDigest,
  decodeCatalog,
} from './catalog-data.js';

const payload = {
  schemaVersion: 1,
  release: {
    packageName: '@happyvertical/sdk-mcp',
    version: '1.0.0',
    revision: 'a'.repeat(40),
  },
  coverage: { inventory: 'complete', intents: 'partial' },
  packages: [
    {
      name: '@happyvertical/sdk-mcp',
      version: '1.0.0',
      description: 'Provides catalog tools',
      exportPaths: ['@happyvertical/sdk-mcp'],
      docsUrl: 'https://example.test/package',
    },
  ],
  capabilities: [
    {
      id: 'catalog.lookup',
      title: 'Look up capabilities',
      aliases: ['search capabilities'],
      effects: ['read'],
      binding: {
        packageName: '@happyvertical/sdk-mcp',
        importPath: '@happyvertical/sdk-mcp',
        symbol: 'lookupCapabilities',
      },
      example: { id: 'lookup', url: 'https://example.test/test' },
    },
  ],
  verifiedAbsences: [
    {
      id: 'catalog.autorun',
      aliases: ['does sdk-mcp auto run tools'],
      packageName: '@happyvertical/sdk-mcp',
      reason: 'Catalog lookup does not invoke tools.',
      evidenceUrl: 'https://example.test/test',
    },
  ],
} satisfies CatalogPayload;

describe('release catalog', () => {
  const data = { ...payload, digest: catalogDigest(payload) };
  test('resolves exact and phrase intents without assuming tool availability', () => {
    const read = decodeCatalog(data);
    const result = lookupCapabilities('how do I search capabilities?', read);
    expect(result).toMatchObject({
      status: 'found',
      matches: [{ binding: { symbol: 'lookupCapabilities' } }],
    });
    expect(result).not.toHaveProperty('available');
    expect(result).not.toHaveProperty('installed');
  });

  test('distinguishes scoped verified absence from partial coverage', () => {
    const read = decodeCatalog(data);
    expect(
      lookupCapabilities('Does sdk-mcp auto run tools?', read),
    ).toMatchObject({
      status: 'absent',
      absence: { packageName: '@happyvertical/sdk-mcp' },
    });
    expect(lookupCapabilities('auto run tools', read)).toMatchObject({
      status: 'unknown',
      diagnostic: 'partial-coverage',
    });
  });

  test('returns an explicit diagnostic for absent or invalid catalog evidence', () => {
    expect(decodeCatalog({ ...data, schemaVersion: 2 })).toEqual({
      diagnostic: 'unsupported-schema',
    });
    expect(decodeCatalog({ ...data, verifiedAbsences: undefined })).toEqual({
      diagnostic: 'partial-input',
    });
    expect(decodeCatalog({ ...data, digest: 'sha256:tampered' })).toEqual({
      diagnostic: 'corrupt',
    });
    expect(
      lookupCapabilities('search capabilities', { diagnostic: 'missing' }),
    ).toEqual({
      status: 'unknown',
      diagnostic: 'missing',
    });
  });
});
