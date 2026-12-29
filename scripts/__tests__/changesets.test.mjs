import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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

for (const prerelease of ['1.0.1-rc.1', '1.0.1-beta.2', '1.0.2-rc.1']) {
  it(`prepares 1.0.1 with only ${prerelease} notes in history`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
    const history = `## ${prerelease} (2026-01-02)\n\n- Candidate note.\n\n${old}`;
    const changelog = `# Notes\n\n## Unreleased\n\n${history}`;
    const log = join(dir.path, 'CHANGELOG.md');
    writeFileSync(log, changelog);
    writeFileSync(join(dir.path, 'package.json'), '{"version":"1.0.1"}');
    if (prerelease === '1.0.2-rc.1') {
      assert.throws(
        () => prepare(dir.path, '2026-01-03'),
        /No changes to release/
      );
      assert.equal(readFileSync(log, 'utf8'), changelog);
      return;
    }
    prepare(dir.path, '2026-01-03');
    assert.equal(
      readFileSync(log, 'utf8'),
      `# Notes\n\n## Unreleased\n\n## 1.0.1 (2026-01-03)\n\n${history}`
    );
  });
}

for (const [separator, whitespace] of [
  ['blank line', '\n\n'],
  ['blank line with trailing spaces', '  \n  \n'],
]) {
  it(`deduplicates a legacy bullet before a ${separator}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
    const write = fixture(dir.path);
    const legacy = `- Fixed a bug.${whitespace}- Another note.`;
    write('CHANGELOG.md', `# Notes\n\n## Unreleased\n\n${legacy}\n\n${old}`);
    write('.changeset/a.md', `${header}Fixed a bug.`);
    prepare(dir.path, '2026-01-02');
    assert.equal(
      readFileSync(join(dir.path, 'CHANGELOG.md'), 'utf8'),
      `# Notes\n\n## Unreleased\n\n## 1.0.1-rc.1 (2026-01-02)\n\n${legacy}\n- Last.\n\n${old}`
    );
  });
}

for (const [file, legacyStart] of [
  ['concurrent-landing.md', '- Retry branch verification when the merge queue'],
  ['review-and-repair-ranges.md', '- Verify the live target before refreshing'],
  [
    'fit-review-terms-action.md',
    '- Keep **Review terms** beside the notification title',
  ],
]) {
  it(`prepares 0.1.3 without repeating the legacy note for ${file}`, async () => {
    const root = join(import.meta.dirname, '../..');
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    const [, unreleased] = changelog.split(/^## /m);
    // The first release consumes both inputs to this migration.
    if (!existsSync(join(root, '.changeset', file))) {
      assert.ok(!unreleased.includes(legacyStart));
      return;
    }
    await using dir = await mkdtempDisposable(join(tmpdir(), 'notes-'));
    await using without = await mkdtempDisposable(join(tmpdir(), 'notes-'));
    for (const path of [dir.path, without.path]) {
      cpSync(join(root, '.changeset'), join(path, '.changeset'), {
        recursive: true,
      });
      writeFileSync(join(path, 'CHANGELOG.md'), changelog);
      writeFileSync(join(path, 'package.json'), '{"version":"0.1.3"}');
    }
    unlinkSync(join(without.path, '.changeset', file));
    prepare(without.path, '2026-01-03');
    prepare(dir.path, '2026-01-03');
    const actual = readFileSync(join(dir.path, 'CHANGELOG.md'), 'utf8');
    const expected = readFileSync(join(without.path, 'CHANGELOG.md'), 'utf8');
    const [, , release] = actual.split(/^## /m);
    assert.ok(release.startsWith('0.1.3 (2026-01-03)\n'));
    assert.equal(release.split(legacyStart).length - 1, 1);
    assert.equal(actual, expected);
  });
}

for (const base of ['local main', 'explicit main ref', 'pending main merge']) {
  it(`checks new files and committed edits against the review checkout using ${base}`, async () => {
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
    const checkBase = (/** @type {string} */ ref) =>
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, '../changesets.mjs'), '--check'],
        {
          ...options,
          cwd: import.meta.dirname,
          env: {
            ...options.env,
            VESPIARY_TEST_BASE: ref,
            VESPIARY_GATE_REPO: root,
          },
        }
      );
    if (base === 'pending main merge') {
      git('switch', '-q', 'main');
      const updated = start.replace('- Already listed.', '- On main.');
      write('CHANGELOG.md', updated);
      git('add', 'CHANGELOG.md');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'commit',
        '-qm',
        'update main'
      );
      git('switch', '-q', 'topic');
      git('branch', 'MERGE_HEAD', 'main');
      write('CHANGELOG.md', updated);
      assert.throws(() => checkBase(''), /Only releases/);
      write('CHANGELOG.md', start);
      git('branch', '-D', 'MERGE_HEAD');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'merge',
        '--no-commit',
        '--no-ff',
        'main'
      );
      checkBase('');
      git('merge', '--abort');
      return;
    }
    const check = () => checkBase(base === 'local main' ? '' : 'main');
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
    assert.throws(
      () => checkBase('missing-target'),
      /missing-target.*VESPIARY_TEST_BASE/
    );
    git('branch', '-D', 'main');
    assert.throws(() => checkBase(''), /refs\/heads\/main.*VESPIARY_TEST_BASE/);
  });
}
