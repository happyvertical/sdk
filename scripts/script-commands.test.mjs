import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

const scripts = import.meta.dirname;

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'script-commands-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Repository with one release tag and two later commits */
function repository(t, tag) {
  const cwd = temporaryDirectory(t);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'feat: before the release');
  if (tag) git('update-ref', `refs/tags/${tag}`, 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'fix(core): handle "quotes" and $HOME', '-m', 'Body line');
  git('commit', '-q', '--allow-empty', '-m', 'feat!: replace the API');
  mkdirSync(join(cwd, '.changeset'));
  return {
    cwd,
    run: (script, ...args) => spawnSync(process.execPath, [join(scripts, script), ...args], { cwd, env, encoding: 'utf8' }),
  };
}

function changeset(cwd) {
  const files = readdirSync(join(cwd, '.changeset'));
  assert.equal(files.length, 1);
  return readFileSync(join(cwd, '.changeset', files[0]), 'utf8');
}

const expected = `---
"@happyvertical/utils": minor
---

### Breaking Changes

- replace the API

### Features

- replace the API

### Bug Fixes

- handle "quotes" and $HOME (core)
`;

// Git accepts all of these as tag names
const tags = ['v1.0.0', 'v1.0.0;touch${IFS}marker', 'v1.0.0$(touch${IFS}marker)', '-v1.0.0', '--output=marker'];

for (const tag of tags) {
  test(`treats the release tag ${tag} as a name only`, (t) => {
    const { cwd, run } = repository(t, tag);

    const generated = run('auto-changeset.ts');
    assert.equal(generated.status, 0, generated.stderr);
    assert.equal(changeset(cwd), expected);

    const preview = run('release-helper.js', 'preview');
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Found 2 commits since last release/);

    assert.deepEqual(readdirSync(cwd).sort(), ['.changeset', '.git']);
  });
}

test('uses the whole history when there is no release tag', (t) => {
  const { cwd, run } = repository(t);
  assert.equal(run('auto-changeset.ts').status, 0);
  assert.match(changeset(cwd), /- before the release\n/);
});

test('validates commits in a range without a shell', (t) => {
  const { cwd, run } = repository(t, 'v1.0.0');
  const valid = run('validate-conventional-commits.js', 'v1.0.0..HEAD');
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Summary: 2 valid, 0 invalid commits/);

  for (const range of ['HEAD;touch marker', '--output=marker', '-3']) {
    const invalid = run('validate-conventional-commits.js', range);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Error getting commits/);
  }
  const empty = run('validate-conventional-commits.js', 'HEAD..HEAD');
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No commits found/);
  assert.equal(existsSync(join(cwd, 'marker')), false);
});

const standardizeOptions = ['--description', 'Test', '--areas', 'core'];
for (const [script, args] of [
  ['apply-labels.ts', (repo) => [repo]],
  ['standardize-repo.ts', (repo) => ['--repo', repo, ...standardizeOptions]],
]) {
  test(`${script} passes label values to gh unchanged`, (t) => {
    const cwd = temporaryDirectory(t);
    const log = join(cwd, 'gh.log');
    // Stands in for the real gh, so no label is ever changed
    writeFileSync(join(cwd, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(process.argv[3] === 'edit' && process.argv[4] === 'type: bug' ? 1 : 0);
`);
    chmodSync(join(cwd, 'gh'), 0o755);
    const repo = 'example/repo;touch marker';
    spawnSync(process.execPath, [join(scripts, script), ...args(repo)], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${cwd}${delimiter}${process.env.PATH}` },
    });

    const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    for (const call of calls) {
      assert.equal(call[0], 'label');
      assert.deepEqual([call[3], call[4], call[5], call[7], call.length], ['--repo', repo, '--color', '--description', 9]);
    }
    // A label that cannot be edited is created with the same values
    const [edit, create] = calls.filter((call) => call[2] === 'type: bug');
    assert.deepEqual(create, ['label', 'create', ...edit.slice(2)]);
    assert.ok(calls.some((call) => call[8].includes('(~1 day)') || call[8].includes('~1 day')));
    assert.equal(existsSync(join(cwd, 'marker')), false);
  });
}
