import { createHash } from 'node:crypto';

export interface CatalogBinding {
  packageName: string;
  importPath: string;
  symbol: string;
  member?: string;
  memberAccess?: 'awaited-factory-result' | 'class-instance';
}

export interface Capability {
  id: string;
  title: string;
  aliases: string[];
  effects: string[];
  binding: CatalogBinding;
  example: { id: string; url: string };
}

export interface VerifiedAbsence {
  id: string;
  aliases: string[];
  packageName: string;
  reason: string;
  evidenceUrl: string;
}

export interface CatalogPackage {
  name: string;
  version: string;
  description: string;
  exportPaths: string[];
  docsUrl: string;
}

export interface CatalogPayload {
  schemaVersion: 1;
  release: { packageName: string; version: string; revision: string };
  coverage: { inventory: 'complete'; intents: 'partial' };
  packages: CatalogPackage[];
  capabilities: Capability[];
  verifiedAbsences: VerifiedAbsence[];
}

export interface CapabilityCatalog extends CatalogPayload {
  digest: string;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (record(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

export function catalogDigest(payload: CatalogPayload): string {
  const hash = createHash('sha256')
    .update(JSON.stringify(canonical(payload)))
    .digest('hex');
  return `sha256:${hash}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text);
}

function packageRow(value: unknown): value is CatalogPackage {
  return (
    record(value) &&
    text(value.name) &&
    text(value.version) &&
    text(value.description) &&
    strings(value.exportPaths) &&
    text(value.docsUrl)
  );
}

function capabilityRow(value: unknown): value is Capability {
  return (
    record(value) &&
    text(value.id) &&
    text(value.title) &&
    strings(value.aliases) &&
    value.aliases.length > 0 &&
    strings(value.effects) &&
    record(value.binding) &&
    text(value.binding.packageName) &&
    text(value.binding.importPath) &&
    text(value.binding.symbol) &&
    ((value.binding.member === undefined &&
      value.binding.memberAccess === undefined) ||
      (text(value.binding.member) &&
        (value.binding.memberAccess === 'awaited-factory-result' ||
          value.binding.memberAccess === 'class-instance'))) &&
    record(value.example) &&
    text(value.example.id) &&
    text(value.example.url)
  );
}

function absenceRow(value: unknown): value is VerifiedAbsence {
  return (
    record(value) &&
    text(value.id) &&
    strings(value.aliases) &&
    value.aliases.length > 0 &&
    text(value.packageName) &&
    text(value.reason) &&
    text(value.evidenceUrl)
  );
}

export type CatalogDiagnostic =
  | 'missing'
  | 'corrupt'
  | 'partial-input'
  | 'unsupported-schema';

export type CatalogRead =
  | { catalog: CapabilityCatalog; diagnostic?: never }
  | { catalog?: never; diagnostic: CatalogDiagnostic };

export function decodeCatalog(value: unknown): CatalogRead {
  if (!record(value) || typeof value.schemaVersion !== 'number') {
    return { diagnostic: 'corrupt' };
  }
  if (value.schemaVersion !== 1) return { diagnostic: 'unsupported-schema' };
  const sections = [
    'release',
    'coverage',
    'packages',
    'capabilities',
    'verifiedAbsences',
    'digest',
  ];
  if (sections.some((section) => value[section] === undefined)) {
    return { diagnostic: 'partial-input' };
  }
  const {
    release,
    coverage,
    packages,
    capabilities,
    verifiedAbsences,
    digest,
  } = value;
  if (
    !record(release) ||
    release.packageName !== '@happyvertical/sdk-mcp' ||
    !text(release.version) ||
    typeof release.revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(release.revision) ||
    !record(coverage) ||
    coverage.inventory !== 'complete' ||
    coverage.intents !== 'partial' ||
    !Array.isArray(packages) ||
    !packages.every(packageRow) ||
    !Array.isArray(capabilities) ||
    !capabilities.every(capabilityRow) ||
    !Array.isArray(verifiedAbsences) ||
    !verifiedAbsences.every(absenceRow) ||
    !text(digest)
  ) {
    return { diagnostic: 'corrupt' };
  }
  const inventory = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const ids = [...capabilities, ...verifiedAbsences].map((entry) => entry.id);
  const { digest: _digest, ...body } = value;
  if (
    !inventory.has(release.packageName) ||
    inventory.get(release.packageName)?.version !== release.version ||
    inventory.size !== packages.length ||
    new Set(ids).size !== ids.length ||
    capabilities.some(
      ({ binding }) =>
        !inventory
          .get(binding.packageName)
          ?.exportPaths.includes(binding.importPath),
    ) ||
    verifiedAbsences.some((entry) => !inventory.has(entry.packageName)) ||
    catalogDigest(body as unknown as CatalogPayload) !== digest
  ) {
    return { diagnostic: 'corrupt' };
  }
  return { catalog: value as unknown as CapabilityCatalog };
}
