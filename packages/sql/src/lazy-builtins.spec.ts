/**
 * Importing `@happyvertical/sql` for SQLite use must not load
 * `node:child_process` (and the `net`/`dgram` it pulls in). The postgres CLI
 * wrappers and the macOS ACL probe import it lazily, at their use sites.
 *
 * Opening a SQLite database still loads `child_process` through the
 * third-party libsql native loader (`detect-libc`); that is outside this
 * package and not asserted here.
 *
 * Runs in a fresh child process against a library build of `src/index.ts`
 * and diffs `process.moduleLoadList` before and after the import.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPackageConfig } from '../../../vite.config.base';

const run = promisify(execFile);
const packageExternals =
  createPackageConfig('sql').build?.rollupOptions?.external;
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const HEAVY_BUILTINS = [
  'child_process',
  'net',
  'dgram',
  'tls',
  'http',
  'https',
];

let buildDir: string;
let runnerFile: string;

beforeAll(async () => {
  const cache = join(packageRoot, 'node_modules', '.cache');
  await mkdir(cache, { recursive: true });
  buildDir = await mkdtemp(join(cache, 'sdk-lazy-builtins-'));
  const { build } = await import('vite');
  await build({
    configFile: false,
    logLevel: 'silent',
    root: packageRoot,
    build: {
      lib: {
        entry: join(packageRoot, 'src', 'index.ts'),
        formats: ['es'],
        fileName: () => 'entry.mjs',
      },
      outDir: buildDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { external: packageExternals },
    },
  });
  runnerFile = join(buildDir, 'runner.mjs');
  await writeFile(
    runnerFile,
    `// Create stdout first: piping it loads net, which is not the package's doing.
void process.stdout;
const names = () => new Set(process.moduleLoadList
  .filter((m) => m.startsWith('NativeModule '))
  .map((m) => m.slice('NativeModule '.length)));
const before = names();
const sql = await import(process.argv[3]);
console.log(JSON.stringify([...names()].filter((m) => !before.has(m))));
`,
  );
}, 120_000);

afterAll(async () => {
  if (buildDir) await rm(buildDir, { recursive: true, force: true });
});

async function loadedBuiltins(scenario: string): Promise<string[]> {
  const entry = pathToFileURL(join(buildDir, 'entry.mjs')).href;
  const { stdout } = await run(
    process.execPath,
    [runnerFile, scenario, entry],
    {
      cwd: packageRoot,
    },
  );
  return JSON.parse(stdout.trim().split('\n').pop() as string) as string[];
}

describe('heavy node built-ins load lazily', () => {
  it('loads none of them when importing the package', async () => {
    const loaded = await loadedBuiltins('import');
    expect(loaded.filter((m) => HEAVY_BUILTINS.includes(m))).toEqual([]);
  });
});
