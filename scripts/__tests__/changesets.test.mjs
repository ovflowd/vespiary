import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { prepare } from '../changesets.mjs';

const old = '## 1.0.0 (2026-01-01)\n\nEarlier.\n';
const start = `# Notes\n\n## Unreleased\n\n- Already listed.\n\n${old}`;
const header = '---\n"vespiary": patch\n---\n\n';

/** @param {string} root - Temporary checkout
 * @returns {(path:string,body:string)=>void} Fixture writer */
function fixture(root) {
  mkdirSync(join(root, '.changeset'));
  /** @param {string} path - File
   * @param {string} body - Contents */
  const write = (path, body) => {
    writeFileSync(join(root, path), body);
  };
  write('CHANGELOG.md', start);
  write('package.json', '{"version":"1.0.1-rc.1"}');
  write('.changeset/z.md', `${header}Last.`);
  return write;
}

it('prepares exactly the notes read by the release workflow and consumes them once', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
  const root = dir.path;
  const write = fixture(root);
  write('.changeset/a.md', `${header}First\nwrapped.\n`);
  write('.changeset/b.md', `${header}Already listed.`);
  write('.changeset/README.md', 'Help');
  prepare(root, '2026-01-02');
  const body = '- Already listed.\n- First\n  wrapped.\n- Last.\n\n';
  const expected = `# Notes\n\n## Unreleased\n\n## 1.0.1-rc.1 (2026-01-02)\n\n${body}${old}`;
  const log = join(root, 'CHANGELOG.md');
  assert.equal(readFileSync(log, 'utf8'), expected);
  const workflow = readFileSync(
    new URL('../../.github/workflows/release.yml', import.meta.url),
    'utf8'
  );
  const program = /awk -v v="\$version" '([^']+)' CHANGELOG.md/.exec(
    workflow
  )?.[1];
  assert.ok(program);
  const notes = execFileSync('awk', ['-v', 'v=1.0.1-rc.1', program, log], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    timeout: 5000,
  });
  assert.equal(notes, `\n${body}`);
  assert.ok(existsSync(join(root, '.changeset/README.md')));
  assert.ok(!existsSync(join(root, '.changeset/a.md')));
  assert.throws(() => prepare(root), /new package version/);
  assert.equal(readFileSync(log, 'utf8'), expected);
});

it('rejects invalid notes before changing any files', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
  const write = fixture(dir.path);
  for (const body of ['no header', header, `${header}## Another version`]) {
    write('.changeset/zz.md', body);
    assert.throws(() => prepare(dir.path), /zz.md/);
    assert.equal(readFileSync(join(dir.path, 'CHANGELOG.md'), 'utf8'), start);
    assert.ok(existsSync(join(dir.path, '.changeset/z.md')));
  }
});

it('checks new files and committed edits against the review checkout', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
  const root = dir.path;
  const write = fixture(root);
  const options = {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root },
    timeout: 5000,
    stdio: /** @type {const} */ ('pipe'),
  };
  /** @param {string[]} args - Fixture Git arguments */
  const git = (...args) => {
    execFileSync('git', args, options);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'start'
  );
  git('switch', '-qc', 'topic');
  const check = () =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, '../changesets.mjs'), '--check'],
      {
        ...options,
        cwd: import.meta.dirname,
        env: {
          ...options.env,
          VESPIARY_TEST_BASE: 'main',
          VESPIARY_GATE_REPO: root,
        },
      }
    );
  check();
  write('work', 'change');
  assert.throws(check, /Add a new/);
  write('.changeset/new.md', `${header}Work.`);
  check();
  write('CHANGELOG.md', `${start}edited`);
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'edit'
  );
  assert.throws(check, /Only releases/);
  write('CHANGELOG.md', start);
  write('package.json', '{"version":"1.0.1"}');
  prepare(root);
  check();
});
