/**
 * Loaded with `--import` before every test file: the test gets a home, a temp
 * folder and Git settings of its own, whatever the machine or the Vespiary job
 * around the suite has.
 */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** What the machine or a surrounding job says about its user and Git. */
const INHERITED =
  /^(?:VESPIARY_(?!TEST_|GATE_REPO$)\w*|GIT_(?:CONFIG\w*|AUTHOR_\w+|COMMITTER_\w+)|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|(?:CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|COPILOT_HOME))$/;

/**
 * Whether nobody but root and this user can rename or replace a folder or one
 * above it, which the product asks of what it works in.
 *
 * @param {string} folder - A folder without links
 * @returns {boolean} True for a folder such as `/tmp`, which is sticky
 */
const isSafe = folder => {
  const info = lstatSync(folder);
  const own = info.uid === 0 || info.uid === process.getuid?.();
  const open = (info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0;
  return own && !open && (folder === '/' || isSafe(dirname(folder)));
};

/**
 * A place for fixtures when the given temp folder will not do. A review job's
 * `/tmp` is read-only, and a Codex job has an empty `/tmp/.git`, which makes
 * whatever lies below look like part of a repository.
 *
 * @param {string} folder - A folder
 * @returns {boolean} True when fixtures can be made in it
 */
const canHold = folder => {
  try {
    accessSync(folder, constants.W_OK);
  } catch {
    return false;
  }
  return !existsSync(join(folder, '.git'));
};

const isolate = () => {
  for (const name of Object.keys(process.env)) {
    if (INHERITED.test(name)) {
      delete process.env[name];
    }
  }
  // A job runs with 0007, which leaves fixtures open to the group.
  process.umask(0o022);
  // The scratch folder of a job is open to its group.
  const temp = realpathSync(tmpdir());
  if (!isSafe(temp) || !canHold(temp)) {
    process.env.TMPDIR = ['/tmp', '/var/tmp'].find(canHold) ?? temp;
  }
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'vsp-user-'));
  process.env.HOME = home;
  process.on('exit', () => rmSync(home, { recursive: true, force: true }));
};

// Only the test files: what they start gets the environment they give it.
if (
  process.platform !== 'win32' &&
  /(?:\.test|__tests__[\\/]e2e[\\/][\w-]+)\.mjs$/.test(process.argv[1] ?? '')
) {
  isolate();
}
