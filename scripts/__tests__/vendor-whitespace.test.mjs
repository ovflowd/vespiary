import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

it('accepts vendored bundles added verbatim in Git whitespace checks', t => {
  // Git only reads .gitattributes inside a repository, even with --no-index.
  const cwd = mkdtempSync(join(tmpdir(), 'vendor-whitespace-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, env: { PATH: process.env.PATH }, timeout: 10000 };
  const init = spawnSync('git', ['init', '--quiet'], options);
  assert.equal(init.status, 0, init.stderr.toString());
  copyFileSync('.gitattributes', join(cwd, '.gitattributes'));

  for (const file of [
    'web/vendor/markdown-it/markdown-it.esm.min.mjs',
    'web/vendor/mermaid/mermaid.mjs',
  ]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    copyFileSync(file, join(cwd, file));
    const result = spawnSync(
      'git',
      ['diff', '--check', '--no-index', '/dev/null', file],
      { ...options, encoding: 'utf8' }
    );
    // --no-index returns 1 for a difference and adds 2 for whitespace errors.
    assert.equal(result.status, 1, file + result.stderr);
    assert.equal(result.stdout, '', file);
  }
});
