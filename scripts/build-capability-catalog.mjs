import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { catalogDigest, decodeCatalog } from '../packages/sdk-mcp/src/catalog-data.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const mcpName = '@happyvertical/sdk-mcp';
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function exportTarget(target, activeConditions) {
  if (typeof target === 'string' || target === null) return target;
  if (Array.isArray(target)) {
    throw new Error('Catalog export arrays require an explicit resolution policy');
  }
  if (typeof target !== 'object') return undefined;
  for (const [condition, value] of Object.entries(target)) {
    if (activeConditions.has(condition)) {
      const resolved = exportTarget(value, activeConditions);
      if (resolved !== undefined) return resolved;
    }
  }
}

const nodeImport = new Set(['node', 'import', 'default', 'node-addons']);
function declarationTarget(target) {
  if (typeof target === 'string') {
    return target.replace(/\.([cm]?)js$/, '.d.$1ts');
  }
  return target ? (target.types ?? declarationTarget(exportTarget(target, nodeImport))) : undefined;
}

function publicExports(pkg) {
  if (pkg.exports === undefined) return { '.': pkg.main ?? './index.js' };
  if (pkg.exports && Object.keys(pkg.exports).some((key) => key.startsWith('.'))) {
    return pkg.exports;
  }
  return { '.': pkg.exports };
}

export function assertPublicBindings(bindings) {
  const program = ts.createProgram(
    [...new Set(bindings.map(({ declarationPath }) => declarationPath))],
    {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ESNext,
      skipLibCheck: true,
      types: [],
    },
  );
  const checker = program.getTypeChecker();
  const runtimeProgram = ts.createProgram(
    [...new Set(bindings.map(({ runtimePath }) => runtimePath))],
    {
      allowJs: true,
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ESNext,
      skipLibCheck: true,
      types: [],
    },
  );
  const runtimeChecker = runtimeProgram.getTypeChecker();
  for (const { binding, declarationPath, runtimePath } of bindings) {
    const name = `${binding.importPath}:${binding.symbol}`;
    if (!existsSync(runtimePath)) {
      throw new Error(`${name} has no built JavaScript export target: ${runtimePath}`);
    }
    const source = program.getSourceFile(declarationPath);
    const moduleSymbol = source && checker.getSymbolAtLocation(source);
    const exported = moduleSymbol &&
      checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.name === binding.symbol);
    const symbol = exported && (exported.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(exported) : exported);
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Value)) {
      throw new Error(`${name} is not a declared value export`);
    }
    const importedRuntime = runtimeProgram.getSourceFile(runtimePath);
    const runtimeModule = importedRuntime && runtimeChecker.getSymbolAtLocation(importedRuntime);
    if (!runtimeModule || !runtimeChecker.getExportsOfModule(runtimeModule)
      .some((exported) => exported.name === binding.symbol)) {
      throw new Error(`${name} is not an emitted JavaScript export`);
    }
    if (!binding.member) continue;

    const type = checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? source);
    const signatures = binding.memberAccess === 'awaited-factory-result'
      ? type.getCallSignatures() : type.getConstructSignatures();
    if (!signatures.some((signature) => {
      const result = checker.getReturnTypeOfSignature(signature);
      const instance = binding.memberAccess === 'awaited-factory-result'
        ? checker.getAwaitedType(result) : result;
      const member = instance?.getProperty(binding.member);
      return member && checker.getTypeOfSymbolAtLocation(member, member.valueDeclaration ?? source)
        .getCallSignatures().length > 0;
    })) {
      throw new Error(`${name} has no callable ${binding.memberAccess} member ${binding.member}`);
    }
  }
}

export function projectCatalog({ root, revision, verifyBindings = assertPublicBindings }) {
  const sourceUrl = `https://github.com/happyvertical/sdk/blob/${revision}`;
  const manifest = readJson(join(root, 'ecosystem-manifest.json'));
  const packages = [];
  const capabilities = [];
  const verifiedAbsences = [];
  const checks = [];

  for (const entry of manifest.packages) {
    const dir = join(root, entry.path);
    const pkg = readJson(join(dir, 'package.json'));
    if (pkg.private) continue;
    if (pkg.name !== entry.name || !existsSync(join(root, entry.docs.agent))) {
      throw new Error(`Stale package metadata or missing package documentation: ${entry.path}`);
    }
    const publishExports = publicExports(pkg);
    const importPath = (key) => `${pkg.name}${key === '.' ? '' : key.slice(1)}`;
    const evidenceUrl = (path) => {
      const local = resolve(dir, path);
      if (!local.startsWith(`${dir}/`) || !existsSync(local)) {
        throw new Error(`Missing catalog evidence for ${pkg.name}: ${path}`);
      }
      return `${sourceUrl}/${entry.path}/${path}`;
    };

    const exportKeys = Object.keys(publishExports).filter((key) =>
      typeof exportTarget(publishExports[key], nodeImport) === 'string',
    ).sort();
    packages.push({
      name: pkg.name,
      version: pkg.version,
      description: entry.description,
      exportPaths: exportKeys.map(importPath),
      docsUrl: `${sourceUrl}/${entry.docs.agent}`,
    });

    for (const definition of entry.capabilityDefinitions?.capabilities ?? []) {
      const { exportKey, symbol, member, memberAccess, example, ...intent } = definition;
      if (!exportKeys.includes(exportKey) || exportKey.includes('*')) {
        throw new Error(`${intent.id} references a missing public export ${importPath(exportKey)}`);
      }
      const exportEntry = publishExports[exportKey];
      const declaration = declarationTarget(exportEntry);
      if (typeof declaration !== 'string' || !/\.d\.[cm]?ts$/.test(declaration)) {
        throw new Error(`${intent.id} has no public declaration target`);
      }
      const binding = {
        packageName: pkg.name,
        importPath: importPath(exportKey),
        symbol,
        ...(member !== undefined && { member, memberAccess }),
      };
      checks.push({
        binding,
        declarationPath: resolve(dir, declaration),
        runtimePath: resolve(dir, exportTarget(exportEntry, nodeImport)),
      });
      capabilities.push({
        ...intent,
        binding,
        example: { id: example.id, url: evidenceUrl(example.path) },
      });
    }
    for (const { evidencePath, ...absence } of entry.capabilityDefinitions?.verifiedAbsences ?? []) {
      verifiedAbsences.push({
        ...absence,
        packageName: pkg.name,
        evidenceUrl: evidenceUrl(evidencePath),
      });
    }
  }

  verifyBindings(checks);
  const payload = {
    schemaVersion: 1,
    release: { packageName: mcpName, version: packages.find(({ name }) => name === mcpName)?.version, revision },
    coverage: { inventory: 'complete', intents: 'partial' },
    packages,
    capabilities,
    verifiedAbsences,
  };
  const result = { ...payload, digest: catalogDigest(payload) };
  if (!decodeCatalog(result).catalog) throw new Error('Generated capability catalog is invalid');
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const catalog = projectCatalog({ root: repo, revision });
  writeFileSync(join(repo, 'packages/sdk-mcp/dist/capability-catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`);
}
