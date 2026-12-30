/** @import { ChildProcess } from 'child_process' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pathExists } from '#core/file-entry.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { ACCOUNT_DIR, LAUNCH_FILE } from '../constants.mjs';
import { agentEnv } from '../launch-files.mjs';
import { attemptScratch } from '../review-scratch.mjs';
import { PROC_SCRIPT } from '../sandbox-probe.mjs';
import { codexLogin } from './fixtures/logins.mjs';

/** @import { AgentEnvInput, ExecutorRuntime } from '../types.d.ts' */

it('removes locked review credentials on completion and after interruption', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const source = await createSourceRepo();
  h.track(source);
  const home = h.paths.home;
  const jobId = 'j_retry';
  const files = h.paths.job(jobId);
  await mkdir(files.dir, { recursive: true });
  // Stand in for the mount namespace only in this lifecycle test.
  await writeFile(
    join(home, 'bwrap'),
    `#!/bin/sh
if [ -n "$CODEX_HOME" ]; then
  case "$CODEX_HOME" in "$TMPDIR"/*) exit 3 ;; esac
  test -d "$TMPDIR" && test "$TMPDIR" = "$TEMP" && test "$TMPDIR" = "$TMP" || exit 4
fi
if [ -n "$CODEX_HOME" ] && [ -f "$TMPDIR/../../pause" ]; then
  test -f "$CODEX_HOME/auth.json" || exit 2
  chmod 000 "$CODEX_HOME" || exit 2
  echo "$PPID" > "$TMPDIR/../../leader"
  kill -STOP "$PPID"
  mv "$TMPDIR/../../pause" "$TMPDIR/../paused"
  exit 1
fi
while [ "$1" != -- ]; do shift; done
shift
if [ "$1" = /bin/sh ] && [ "$3" = '${PROC_SCRIPT}' ]; then exit 0; fi
exec "$@"
`,
    { mode: 0o700 }
  );
  const commit = git(source, ['rev-parse', 'HEAD']);
  /**
   * @param {string} attempt
   * @returns {Promise<ChildProcess>}
   */
  const launch = async attempt => {
    const managed = attempt !== 'second';
    const scratch = attemptScratch(files.scratch, attempt);
    const spec = {
      version: 1,
      jobId,
      attempt,
      provider: 'codex',
      parser: 'codex',
      model: null,
      command: '/bin/sh',
      args: [
        '-ec',
        managed
          ? `grep -q refresh-old "$CODEX_HOME/auth.json"; test ! -e "$CODEX_HOME/config.toml"; cat ${home}/new > "$CODEX_HOME/auth.json"; mkdir "$CODEX_HOME/locked"; touch "$CODEX_HOME/locked/file"; chmod 000 "$CODEX_HOME/locked"`
          : `test -f README.md; test "$HOME" != ${home}; test "$CODEX_HOME" = "$HOME/.codex"; test ! -e "$CODEX_HOME/auth.json"`,
      ],
      cwd: join(scratch, 'export'),
      review: { root: source, commit, account: managed },
      stdin: 'ignore',
      timeoutMs: 30000,
    };
    await writeFile(join(files.dir, LAUNCH_FILE), JSON.stringify(spec));
    const entry = fileURLToPath(import.meta.resolve('#test/wrapper-entry.mjs'));
    return spawn(process.execPath, [entry, jobId, home], {
      env: {
        ...(managed && { CODEX_HOME: join(files.dir, ACCOUNT_DIR) }),
        PATH: `${home}:${process.env.PATH}`,
        HOME: home,
        TMPDIR: scratch,
      },
      stdio: 'inherit',
    });
  };
  await mkdir(join(home, '.codex'));
  await writeFile(join(home, '.codex', 'auth.json'), '{}');
  const account = join(files.dir, ACCOUNT_DIR);
  await mkdir(account);
  await writeFile(join(account, 'auth.json'), codexLogin('old'));
  const renewed = codexLogin('new', { at: 5 });
  await writeFile(join(home, 'new'), renewed);
  await writeFile(join(account, 'config.toml'), 'private');
  const stale = attemptScratch(files.scratch, 'first');
  await writeFile(join(files.dir, 'pause'), '');
  const first = await launch('first');
  t.after(() => {
    first.kill('SIGKILL');
  });
  const died = once(first, 'exit');
  await waitUntil(() => pathExists(join(stale, 'paused')), {
    what: 'first export',
  });
  const leader = await readFile(join(files.dir, 'leader'), 'utf8');
  // Paused, it would outlive the test run.
  t.after(() => process.kill(Number(leader), 'SIGKILL'));
  first.kill('SIGKILL');
  const [, signal] = await died;
  assert.equal(signal, 'SIGKILL');
  const second = await launch('second');
  const [code] = await once(second, 'exit');
  const status = await readFile(files.status, 'utf8');
  assert.equal(code, 0, status);
  assert.equal(JSON.parse(status).attempt, 'second');
  const left = await pathExists(stale);
  assert.equal(left, false);

  const managed = await launch('managed');
  const [result] = await once(managed, 'exit');
  assert.equal(result, 0);
  const remaining = await pathExists(attemptScratch(files.scratch, 'managed'));
  assert.equal(remaining, false);
  const refreshed = await readFile(join(account, 'auth.json'), 'utf8');
  assert.equal(refreshed, renewed);
});

it('uses scratch HOME and preserves managed credential directories for review providers', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const { home } = h.paths;
  const jobId = 'j_login';
  const files = h.paths.job(jobId);
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      paths: h.paths,
      baseEnv: { HOME: home },
    })
  );
  for (const key of [
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'COPILOT_HOME',
    'GROK_HOME',
    'XDG_DATA_HOME',
  ]) {
    const account = join(files.dir, ACCOUNT_DIR);
    for (const env of [{}, { [key]: account }]) {
      const input = /** @type {AgentEnvInput} */ (
        /** @type {unknown} */ ({
          jobId,
          project: { name: 'demo' },
          workspace: { root: join(home, 'checkout'), isGit: true },
          identity: [],
          endpoint: null,
          signing: null,
          tools: null,
          reviewExport: true,
          invocation: { env },
        })
      );
      const actual = await agentEnv(runtime, input);
      assert.equal(actual.HOME, files.scratch);
      assert.equal(actual[key], env[key]);
      assert.equal(actual.npm_config_cache, join(files.scratch, '.npm'));
    }
  }
});
