import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtempDisposable, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  CONFIG_FILE,
  lintMarkdown,
  markdownFiles,
} from '#scripts/lint-markdown.mjs';
import { ROOT } from '#test/repo.mjs';

const run = promisify(execFile);

/**
 * Writes files below a folder, making their folders.
 *
 * @param {string} root - The folder
 * @param {Record<string, string>} files - Each path below it, with its text
 * @returns {Promise<void>}
 */
const writeFiles = async (root, files) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
};

describe('the Markdown lint', () => {
  it('lists the Markdown files Git tracks, but not vendored or untracked ones', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-md-'));
    const git = (/** @type {string[]} */ ...args) =>
      run('git', ['-C', dir.path, ...args]);

    await writeFiles(dir.path, {
      'README.md': '# A\n',
      'docs/b.md': '# B\n',
      'docs/gone.md': '# Gone\n',
      'docs/notes.txt': 'not Markdown',
      'web/vendor/e/e.md': '# E\n',
    });
    await git('init', '--quiet');
    await git('add', '.');
    await rm(join(dir.path, 'docs', 'gone.md'));
    await writeFiles(dir.path, {
      'docs/new.md': '# New, not added\n',
      '.claude/notes.md': '# Notes\n',
    });

    const files = await markdownFiles(dir.path);

    assert.deepEqual(files, ['README.md', 'docs/b.md']);
  });

  it('lints tracked Markdown from a history-free export', async () => {
    await using repo = await mkdtempDisposable(join(tmpdir(), 'index-'));
    await using dir = await mkdtempDisposable(join(tmpdir(), 'export-'));
    await writeFiles(repo.path, {
      'tracked.md': '# Good\n',
      'missing.md': '# Missing\n',
    });
    await run('git', ['-C', repo.path, 'init', '--quiet']);
    await run('git', ['-C', repo.path, 'add', '.']);
    await cp(join(ROOT, CONFIG_FILE), join(dir.path, CONFIG_FILE));
    for (const [content, count] of [
      ['# Good\n', 0],
      ['# Bad\n\n#Oops\n', 1],
    ]) {
      await writeFiles(dir.path, {
        'tracked.md': String(content),
        'untracked.md': '#Oops\n',
      });
      const files = await markdownFiles(dir.path, repo.path);
      assert.deepEqual(files, ['tracked.md']);
      const problems = await lintMarkdown({ root: dir.path, files });
      assert.equal(problems.length, count);
    }
  });

  it("reports each problem with its place and rule, under the repository's rules", async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-md-'));

    await cp(join(ROOT, CONFIG_FILE), join(dir.path, CONFIG_FILE));
    await writeFiles(dir.path, {
      'good.md':
        '# Good\n\nA line that is longer than eighty columns is fine here, since prose is wrapped by hand.\n',
      'bad.md': '# Bad\n\n#No space\n',
    });

    const problems = await lintMarkdown({
      root: dir.path,
      files: ['good.md', 'bad.md'],
    });

    assert.deepEqual(problems, [
      'bad.md:3:1 MD018/no-missing-space-atx No space after hash on atx style heading',
    ]);
  });
});
