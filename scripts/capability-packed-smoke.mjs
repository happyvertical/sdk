import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const consumer = mkdtempSync(join(tmpdir(), 'sdk-capability-packed-'));
const tarballs = join(consumer, 'tarballs');
mkdirSync(tarballs);
const run = (command, args, cwd = consumer) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } });

function installTarball(shortName) {
  const dir = join(root, 'packages', shortName);
  const { name } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const destination = join(tarballs, shortName);
  mkdirSync(destination);
  run('pnpm', ['pack', '--pack-destination', destination], dir);
  const [archive, ...others] = readdirSync(destination);
  assert.ok(archive?.endsWith('.tgz') && others.length === 0);
  const installed = join(consumer, 'node_modules', name);
  mkdirSync(installed, { recursive: true });
  run('tar', ['-xzf', join(destination, archive), '--strip-components=1'], installed);
}

try {
  installTarball('sdk-mcp');
  writeFileSync(join(consumer, 'lookup.mjs'), `
import assert from 'node:assert/strict';
import catalog from '@happyvertical/sdk-mcp/capability-catalog.json' with { type: 'json' };
import { lookupCapabilities, readCapabilityCatalog } from '@happyvertical/sdk-mcp/capability-catalog';
assert.deepEqual(readCapabilityCatalog().catalog, catalog);
for (const [query, importPath, symbol, member] of [
  ['can the sdk read xlsx?', '@happyvertical/spreadsheets', 'getSpreadsheets', 'read'],
  ['send an email', '@happyvertical/email', 'getEmailClient', 'send'],
  ['S3 storage', '@happyvertical/files', 'getFilesystem', 'read'],
  ['send a slack message', '@happyvertical/messages', 'getMessageClient', 'send'],
  ['send SMS', '@happyvertical/messages', 'getMessageClient', 'send'],
  ['does @happyvertical/messages send sms?', '@happyvertical/messages', 'getMessageClient', 'send'],
  ['create a stripe checkout', '@happyvertical/payments/stripe', 'StripeAdapter', 'createPaymentOption'],
]) {
  const result = lookupCapabilities(query);
  assert.equal(result.status, 'found');
  assert.deepEqual(
    [result.matches[0].binding.importPath, result.matches[0].binding.symbol, result.matches[0].binding.member],
    [importPath, symbol, member],
  );
  assert.equal(result.evidence.digest, catalog.digest);
}
assert.equal(lookupCapabilities('does @happyvertical/spreadsheets read legacy xls?').status, 'absent');
assert.equal(lookupCapabilities('read legacy xls').diagnostic, 'partial-coverage');
assert.equal(readCapabilityCatalog(new URL('./missing.json', import.meta.url)).diagnostic, 'missing');
`);
  run(process.execPath, ['lookup.mjs']);
  console.log('Packed SDK catalog resolves XLSX, email and Stripe without SDK dependencies or AI credentials');

  for (const external of ['ignore', 'typescript']) {
    cpSync(
      realpathSync(join(root, 'packages/sdk-mcp/node_modules', external)),
      join(consumer, 'node_modules', external),
      { recursive: true },
    );
  }
  mkdirSync(join(consumer, 'app'));
  writeFileSync(join(consumer, 'app/imports.ts'), `
import { getSpreadsheets } from '@happyvertical/spreadsheets';
export const readWorkbook = () => getSpreadsheets({ type: 'xlsx' });
`);
  writeFileSync(join(consumer, 'reuse.mjs'), `
import assert from 'node:assert/strict';
import catalog from '@happyvertical/sdk-mcp/capability-catalog.json' with { type: 'json' };
import { reviewReuse } from '@happyvertical/sdk-mcp/review-reuse';
const result = await reviewReuse('./app', catalog.capabilities);
assert.equal(result.status, 'findings');
assert.ok(result.findings.some((item) =>
  item.capabilityId === 'spreadsheet.read-xlsx' && item.kind === 'sdk-import'));
`);
  run(process.execPath, ['reuse.mjs']);
  console.log('Packed reuse review recognized an SDK import without its owning package installed');

  for (const pkg of ['spreadsheets', 'email', 'payments', 'files', 'messages']) installTarball(pkg);

  copyFileSync(join(root, 'packages/spreadsheets/test/fixtures/iris-excel.xlsx'), join(consumer, 'workbook.xlsx'));
  writeFileSync(join(consumer, 'workbook.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getSpreadsheets } from '@happyvertical/spreadsheets';
const reader = await getSpreadsheets({ type: 'xlsx' });
const workbook = await reader.read(readFileSync(new URL('./workbook.xlsx', import.meta.url)));
assert.ok(workbook.sheets.length > 0);
await assert.rejects(getSpreadsheets({ type: 'xls' }), { code: 'UNSUPPORTED_FORMAT' });
`);
  run(process.execPath, ['workbook.mjs']);
  console.log('Packed spreadsheet API read the Excel fixture without provider credentials');

  const installedMcp = join(consumer, 'node_modules/@happyvertical/sdk-mcp/dist');
  const { capabilities } = JSON.parse(readFileSync(join(installedMcp, 'capability-catalog.json')));
  const source = capabilities.map(({ binding }, index) => {
    const name = `capability${index}`;
    const instance = binding.memberAccess === 'class-instance' ? `InstanceType<typeof ${name}>`
      : `Awaited<ReturnType<typeof ${name}>>`;
    const check = binding.member
      ? `type Member${index} = ${instance}[${JSON.stringify(binding.member)}];
const member${index}IsAny: IsAny<Member${index}> = false;`
      : `const symbol${index}IsAny: IsAny<typeof ${name}> = false;`;
    return `import { ${binding.symbol} as ${name} } from ${JSON.stringify(binding.importPath)};\n${check}`;
  }).join('\n');
  writeFileSync(join(consumer, 'bindings.mts'), `type IsAny<T> = 0 extends (1 & T) ? true : false;\n${source}\n`);
  run(process.execPath, [
    join(root, 'node_modules/typescript/bin/tsc'),
    '--noEmit', '--strict', '--skipLibCheck', '--module', 'NodeNext', 'bindings.mts',
  ]);
  console.log('Packed TypeScript export and member resolution passed');
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
