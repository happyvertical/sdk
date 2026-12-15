import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectCatalog } from './build-capability-catalog.mjs';

test('catalog generation stops on missing exports, symbols, members or evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-catalog-build-'));
  const packageDir = join(root, 'packages/sdk-mcp');
  const name = '@happyvertical/sdk-mcp';
  const revision = 'a'.repeat(40);
  const manifestPath = join(root, 'ecosystem-manifest.json');
  const packagePath = join(packageDir, 'package.json');
  const dts = join(packageDir, 'index.d.ts');
  const runtime = join(packageDir, 'index.js');
  const putJson = (path, data) => writeFileSync(path, JSON.stringify(data));
  const exports = { './bench': { types: './index.d.ts', default: './index.js' } };
  const makePackage = (exports) => ({ name, version: '1.0.0', type: 'module', exports });
  try {
    mkdirSync(packageDir, { recursive: true });
    const entry = {
      name,
      path: 'packages/sdk-mcp',
      description: 'Temporary public package',
      docs: { agent: 'packages/sdk-mcp/AGENT.md' },
      capabilityDefinitions: { capabilities: [{
        id: 'test.bench',
        title: 'Run a bench test',
        aliases: ['bench test'],
        effects: ['read'],
        exportKey: './bench',
        symbol: 'example',
        member: 'run',
        memberAccess: 'awaited-factory-result',
        example: { id: 'example-fixture', path: 'example.test.js' },
      }] },
    };
    putJson(manifestPath, { packages: [entry] });
    putJson(packagePath, makePackage(exports));
    writeFileSync(join(packageDir, 'AGENT.md'), 'Temporary package guidance.');
    writeFileSync(join(packageDir, 'example.test.js'), 'export {};');
    writeFileSync(runtime, 'export const example = async () => ({ run() {} });');
    const goodDeclaration = 'export declare function example(): Promise<{ run(): void }>;';
    writeFileSync(dts, goodDeclaration);
    const build = () => projectCatalog({ root, revision });
    const catalog = build();
    assert.equal(catalog.capabilities[0].binding.importPath, `${name}/bench`);
    assert.deepEqual(build(), catalog);

    putJson(packagePath, makePackage({}));
    assert.throws(build, /missing public export/);
    putJson(packagePath, makePackage(exports));
    writeFileSync(dts, 'export declare const unlisted: string;');
    assert.throws(build, /not a declared value export/);
    writeFileSync(dts, 'export declare function example(): Promise<{ other(): void }>;');
    assert.throws(build, /has no callable awaited-factory-result member run/);
    writeFileSync(dts, goodDeclaration);
    writeFileSync(runtime, 'export const unlisted = () => null;');
    assert.throws(build, /not an emitted JavaScript export/);
    rmSync(runtime);
    assert.throws(build, /has no built JavaScript export target/);
    rmSync(join(packageDir, 'example.test.js'));
    assert.throws(build, /Missing catalog evidence/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
