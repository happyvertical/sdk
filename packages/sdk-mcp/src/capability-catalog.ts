import { readFileSync } from 'node:fs';
import { type CatalogRead, decodeCatalog } from './catalog-data.js';

export type {
  Capability,
  CapabilityCatalog,
  CatalogBinding,
  CatalogPackage,
  VerifiedAbsence,
} from './catalog-data.js';

const packedCatalogUrl = new URL('./capability-catalog.json', import.meta.url);

export function readCapabilityCatalog(url = packedCatalogUrl): CatalogRead {
  let contents: string;
  try {
    contents = readFileSync(url, 'utf8');
  } catch (error) {
    return {
      diagnostic:
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'missing'
          : 'corrupt',
    };
  }
  try {
    return decodeCatalog(JSON.parse(contents));
  } catch {
    return { diagnostic: 'corrupt' };
  }
}

function normalize(query: string): string {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9@/]+/g, ' ')
    .trim();
}

export function lookupCapabilities(
  query: string,
  input = readCapabilityCatalog(),
) {
  if (!input.catalog) {
    return { status: 'unknown' as const, diagnostic: input.diagnostic };
  }
  const {
    release,
    digest,
    coverage,
    capabilities,
    verifiedAbsences,
    packages,
  } = input.catalog;
  const evidence = { release, digest, coverage };
  const normalized = normalize(query);
  const matches = capabilities
    .map((capability) => ({
      capability,
      score: Math.max(
        0,
        ...[capability.id, capability.title, ...capability.aliases].map(
          (alias) => {
            const phrase = normalize(alias);
            if (phrase === normalized) return phrase.length + normalized.length;
            return ` ${normalized} `.includes(` ${phrase} `)
              ? phrase.length
              : 0;
          },
        ),
      ),
    }))
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.capability.id.localeCompare(b.capability.id, 'en'),
    )
    .map(({ capability }) => ({
      ...capability,
      package: packages.find(
        ({ name }) => name === capability.binding.packageName,
      ),
    }));
  if (matches.length) return { status: 'found' as const, evidence, matches };

  const absence = verifiedAbsences.find((entry) =>
    entry.aliases.some((alias) => normalize(alias) === normalized),
  );
  if (absence) return { status: 'absent' as const, evidence, absence };

  return {
    status: 'unknown' as const,
    diagnostic: 'partial-coverage' as const,
    evidence,
  };
}
