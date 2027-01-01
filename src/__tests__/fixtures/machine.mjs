/**
 * Loaded with `--import` before every test file: the test gets a home, a temp
 * folder and Git settings of its own, whatever the machine or the Vespiary job
 * around the suite has, and does not wait for the disk.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';

/** What the machine or a surrounding job says about its user and Git. */
const INHERITED =
  /^(?:VESPIARY_(?!TEST_|GATE_REPO$|REQUIRE_REVIEW_SANDBOX$)\w*|GIT_(?:CONFIG\w*|AUTHOR_\w+|COMMITTER_\w+)|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|(?:CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|COPILOT_HOME))$/;

/** Tells the threads of a test, such as those of a store, that they are one's. */
const IN_TEST = 'vespiary.test';

/** Tests that each start hundreds of Git processes. */
const STARTS_MANY = /[\\/]git[\\/]queue[\\/]__tests__[\\/]/;

const isolate = () => {
  for (const name of Object.keys(process.env)) {
    if (INHERITED.test(name)) {
      delete process.env[name];
    }
  }
  // A job runs with 0007, which leaves fixtures open to the group.
  process.umask(0o022);
  // Stay on the job's writable mount. mkdtemp gives each file a private 0700
  // directory, even when the parent is shared and has a .git of its own.
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'v-'));
  process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
  process.env.TMPDIR = temp;
  process.env.HOME = join(temp, 'home');
  mkdirSync(process.env.HOME, { mode: 0o700 });
};

// Only the test files: what they start gets the environment they give it.
if (
  process.platform !== 'win32' &&
  /(?:\.test|__tests__[\\/]e2e[\\/][\w-]+)\.mjs$/.test(process.argv[1] ?? '')
) {
  isolate();
  if (STARTS_MANY.test(process.argv[1])) {
    // A start copies the page tables of this process, so it takes longer the
    // more garbage waits here. It has to be set before the modules are loaded.
    // Other tests get slower with it, because they collect more often.
    setFlagsFromString('--semi-space-growth-factor=1');
  }
  await import('./no-waits.mjs');
  setEnvironmentData(IN_TEST, true);
}

if (getEnvironmentData(IN_TEST)) {
  await import('./unsynced.mjs');
}
