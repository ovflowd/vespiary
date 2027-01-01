import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { GIT_TIMEOUTS } from '#executor/constants.mjs';
import { commitAlone } from '#executor/workspace-context.mjs';

import {
  RAW_ATTRIBUTES,
  SNAPSHOT_AUTHOR,
  SOURCE_BRANCH,
  SYNC_DEFAULTS,
} from './constants.mjs';
import { sourcesDir, writeRunFiles } from './credentials.mjs';
import { newIndex } from './snapshot-index.mjs';
import { transportOf } from './transports.mjs';
import { checkTree } from './tree.mjs';

/** @import { ExtractReport } from './types.d.ts' */

/**
 * @import {
 *   PullInput,
 *   SnapshotState,
 *   SourceGit,
 *   SyncOptions,
 * } from './types.d.ts'
 */

const locks = createKeyedLocks();

/**
 * A project's sync options with the defaults filled in.
 *
 * @param {Partial<SyncOptions> | null | undefined} sync - The project's own
 * @returns {SyncOptions} The options
 */
export const syncOptions = sync => ({ ...SYNC_DEFAULTS, ...sync });

/**
 * Where a file project's last pull is recorded: under its id, so a new
 * project that reuses a removed one's name never takes its snapshot for
 * fresh.
 *
 * @param {string} home - The Vespiary home
 * @param {string} project - The project id
 * @returns {string} The state file
 */
const statePath = (home, project) =>
  join(sourcesDir(home), 'projects', project, 'state.json');

/**
 * What the last pull of a file project found, or null before the first.
 *
 * @param {string} home - The Vespiary home
 * @param {string} project - The project id
 * @returns {Promise<SnapshotState | null>} The state
 */
export const readSnapshotState = (home, project) =>
  readJson(statePath(home, project), null);

/**
 * git arguments that make a commit as Vespiary, never running hooks.
 *
 * @returns {string[]} The arguments
 */
const commitConfig = () => [
  '-c',
  `user.name=${SNAPSHOT_AUTHOR.name}`,
  '-c',
  `user.email=${SNAPSHOT_AUTHOR.email}`,
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.hooksPath=/dev/null',
];

/**
 * Creates the project's local repository on the snapshot branch, if needed.
 * `info/attributes` keeps every blob the remote's exact bytes.
 *
 * @param {SourceGit} git - git, bound to an environment
 * @param {string} repoDir - The repository
 * @returns {Promise<void>}
 */
const ensureSnapshotRepo = async (git, repoDir) => {
  const gitDir = join(repoDir, '.git');
  const exists = await pathExists(gitDir);

  if (!exists) {
    await mkdir(repoDir, { recursive: true, mode: 0o700 });
    await git.run(['init', '--quiet', `--initial-branch=${SOURCE_BRANCH}`], {
      cwd: repoDir,
    });
  }

  await mkdir(join(gitDir, 'info'), { recursive: true });
  await writeFile(join(gitDir, 'info', 'attributes'), RAW_ATTRIBUTES);
};

/**
 * Moves a file or folder, copying when it crosses file systems.
 *
 * @param {string} from - The source
 * @param {string} to - The target
 * @returns {Promise<void>}
 */
const moveEntry = async (from, to) => {
  try {
    await rename(from, to);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EXDEV') {
      throw error;
    }

    await cp(from, to, { recursive: true, verbatimSymlinks: true });
    await rm(from, { recursive: true, force: true });
  }
};

/**
 * Replaces the repository's working tree with a pulled tree, keeping `.git`.
 *
 * @param {string} repoDir - The repository
 * @param {string} tree - The pulled tree, on the same file system
 * @returns {Promise<void>}
 */
const replaceWorkingTree = async (repoDir, tree) => {
  const current = await readdir(repoDir);

  for (const name of current) {
    if (name !== '.git') {
      await rm(join(repoDir, name), { recursive: true, force: true });
    }
  }

  const pulled = await readdir(tree);

  for (const name of pulled) {
    await moveEntry(join(tree, name), join(repoDir, name));
  }
};

/**
 * Commits the working tree on the snapshot branch when it changed (or when
 * the branch has no commit yet), with the pull's totals as trailers. It is
 * staged in an index of the pull's own, never in the one of the Git folder,
 * which jobs can write.
 *
 * @param {SourceGit} git - git, bound to an environment
 * @param {string} repoDir - The repository
 * @param {{ label: string, files: number, bytes: number, skipped: number }}
 * pull - What was pulled, for the message
 * @returns {Promise<{ commit: string, changed: boolean, left: string[] }>}
 * The branch head, whether this pull made it, and folders of an earlier pull
 * that could not be removed
 */
const commitSnapshot = async (git, repoDir, pull) => {
  const index = await newIndex(repoDir);
  const at = { cwd: repoDir, env: { GIT_INDEX_FILE: index.file } };
  await git.run(['symbolic-ref', 'HEAD', `refs/heads/${SOURCE_BRANCH}`], at);
  // The snapshot holds what the remote holds: neither a `.gitignore` from the
  // remote nor the daemon user's global excludes may leave a file out.
  // Each file of a first snapshot is flushed to the disk, which takes long.
  await git.run(
    ['-c', 'core.excludesFile=/dev/null', 'add', '--all', '--force', '--', '.'],
    { ...at, timeoutMs: GIT_TIMEOUTS.clone }
  );
  const head = await git.probe(['rev-parse', '--verify', 'HEAD'], at);
  const status = await git.run(
    ['status', '--porcelain', '--ignore-submodules=dirty'],
    at
  );
  const changed = head === null || status.trim() !== '';

  if (changed) {
    await commitAlone(
      [
        ...commitConfig(),
        'commit',
        '--quiet',
        '--allow-empty',
        '--no-verify',
        '-m',
        `Snapshot of ${pull.label}\n\n` +
          `Vespiary-Files: ${pull.files}\n` +
          `Vespiary-Bytes: ${pull.bytes}\n` +
          `Vespiary-Skipped: ${pull.skipped}`,
      ],
      at,
      git.run
    );
  }

  const commit = await git.run(['rev-parse', 'HEAD'], at);

  return { commit: commit.trim(), changed, left: index.left };
};

/**
 * Copies a remote's root into a fresh folder and checks it. The caller
 * removes `dir`.
 *
 * @param {PullInput} input - The remote, its credentials and the limits
 * @param {string} dir - A fresh temporary folder
 * @returns {Promise<{ tree: string, report: ExtractReport }>}
 * The checked tree and what was skipped
 */
export const pullTree = async (input, dir) => {
  const sync = syncOptions(input.sync);
  const files = await writeRunFiles(
    input.home,
    input.remote,
    input.credentials
  );

  try {
    const tree = join(dir, 'tree');
    const pulled = await transportOf(input.remote.kind).pull(
      {
        tools: input.tools,
        remote: input.remote,
        files,
        password: input.credentials.password,
      },
      tree,
      {
        maxBytes: sync.maxBytes,
        maxFiles: sync.maxFiles,
        timeoutMs: sync.timeoutSec * SECOND_MS,
      }
    );
    const exists = await pathExists(tree);

    if (!exists) {
      await mkdir(tree, { recursive: true, mode: 0o700 });
    }

    const report = await checkTree(tree, sync, pulled?.skipped ?? []);

    return { tree, report };
  } finally {
    await files.dispose();
  }
};

/**
 * A fresh temporary folder for one pull.
 *
 * @param {string} home - The Vespiary home
 * @returns {Promise<string>} The folder
 */
export const pullDir = async home => {
  const base = join(sourcesDir(home), 'pulls');
  await mkdir(base, { recursive: true, mode: 0o700 });

  return mkdtemp(join(base, 'pull-'));
};

/**
 * Pulls a file project's remote root into its local repository and commits
 * it on `vespiary/source` when anything changed. Skipped when the last pull
 * is younger than the project's `sync.maxAgeMin`, unless `force`.
 *
 * @param {PullInput} input - The project, its remote, credentials, tools,
 * git and limits
 * @returns {Promise<SnapshotState>} The snapshot now at the branch head
 */
export const pullSnapshot = input =>
  locks.run(input.repoDir, async () => {
    const sync = syncOptions(input.sync);
    const previous = await readSnapshotState(input.home, input.project);
    const now = input.clock.now();
    const fresh =
      previous !== null &&
      !input.force &&
      now - previous.pulledAt < sync.maxAgeMin * MINUTE_MS;
    const repoReady = await pathExists(join(input.repoDir, '.git'));

    if (fresh && repoReady) {
      return /** @type {SnapshotState} */ (previous);
    }

    const dir = await pullDir(input.home);

    try {
      const { tree, report } = await pullTree(input, dir);
      await ensureSnapshotRepo(input.git, input.repoDir);
      await replaceWorkingTree(input.repoDir, tree);
      const { commit, changed, left } = await commitSnapshot(
        input.git,
        input.repoDir,
        {
          label: `${input.remote.kind}://${input.remote.host}/${input.remote.share ? `${input.remote.share}/` : ''}${input.remote.root}`,
          files: report.files,
          bytes: report.bytes,
          skipped: report.skipped.length,
        }
      );
      if (left.length > 0) {
        input.log?.warn(
          { left },
          'could not remove folders of an earlier pull from the snapshot repository'
        );
      }

      /** @type {SnapshotState} */
      const state = {
        pulledAt: now,
        commit,
        changed,
        files: report.files,
        bytes: report.bytes,
        skipped: report.skipped.slice(0, 200),
      };
      await mkdir(join(sourcesDir(input.home), 'projects', input.project), {
        recursive: true,
        mode: 0o700,
      });
      await writeJsonAtomic(statePath(input.home, input.project), state);

      return state;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
