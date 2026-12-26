import {
  constants,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { isAccessible, lstatOrNull, readTextFile } from '#core/fs.mjs';
import { SNAPSHOT_INDEX_PREFIX } from '#sources/constants.mjs';

import { isOwnList, moveForeign } from './checkouts.mjs';
import { OWN_GIT, PERMISSION_BITS, PROTECTED_CONFIG } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodIfAllowed, chmodNoFollow, shareClosed } from './files.mjs';
import { fetchBranches, readShallow } from './origin-fetch.mjs';

/**
 * @import {
 *   GitConfigPair,
 *   GuardSnapshot,
 *   RepairInput,
 *   Workspace,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

/** With it, git also reads a `config.worktree` in the git dir of a worktree. */
const WORKTREE_CONFIG = 'extensions.worktreeConfig';

/** What git acts on in a git dir: agents may read it, but never write it. */
const CLOSED = ['config', 'hooks', 'info'];

/**
 * Parses `git config --get-regexp` output ("key value" lines, the value may
 * hold spaces).
 *
 * @param {string | null} output - git's output, or null when it failed
 * @returns {GitConfigPair[]} Keys and values, in file order
 */
export const parseConfigList = output => {
  if (!output) {
    return [];
  }

  return output
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const space = line.indexOf(' ');

      return space === -1
        ? [line, '']
        : [line.slice(0, space), line.slice(space + 1)];
    });
};

/**
 * The protected keys a repository config holds now.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} configFile - The repository's config file
 * @returns {Promise<GitConfigPair[]>} Keys and values, in file order
 */
const protectedConfig = async (context, configFile) => {
  const out = await context.probe(
    ['config', '-f', configFile, '--get-regexp', PROTECTED_CONFIG.source],
    { env: context.env }
  );

  return parseConfigList(out);
};

/**
 * The protected keys in `config.worktree`. Git reads that file too once a
 * sparse checkout has turned `extensions.worktreeConfig` on, and copies it to
 * new worktrees. The keys of a sparse checkout itself are left out: in a
 * project folder, its owner can set them while a job runs.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} commonDir - The shared git dir
 * @returns {Promise<GitConfigPair[] | undefined>} Keys and values, or undefined
 * when isolated: git does not read the file then, and an agent can put a link to
 * one of the daemon's files there
 */
const worktreeConfig = async (context, commonDir) => {
  if (context.isolated) {
    return undefined;
  }

  const file = join(commonDir, 'config.worktree');
  const pairs = await protectedConfig(context, file);

  return pairs.filter(([key]) => !key.startsWith('core.sparse'));
};

/**
 * What a job must leave as it found it in the shared repository.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string | null} commonDir - The shared git dir, or null for a plain
 * folder
 * @returns {Promise<GuardSnapshot | null>} Its protected config and whether it
 * is shallow, or null without one
 */
export const snapshotRepo = async (context, commonDir) => {
  if (!commonDir) {
    return null;
  }

  const config = await protectedConfig(context, join(commonDir, 'config'));
  const forWorktree = await worktreeConfig(context, commonDir);
  const shallow = await pathExists(join(commonDir, 'shallow'));

  return { config, worktreeConfig: forWorktree, shallow };
};

/**
 * Changes a repository's config. Isolated, git changes a copy in a folder only
 * the daemon gets into, and the finished file takes the config's place.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} configFile - The config file
 * @param {string[][]} edits - The arguments of each `git config`
 * @returns {Promise<void>}
 */
export const editConfig = async (context, configFile, edits) => {
  const { env, isolated } = context;
  /**
   * @param {string} file - The config, or its copy
   * @returns {Promise<void>}
   */
  const change = async file => {
    for (const edit of edits) {
      // A key that is already gone is no failure.
      const git = edit[0] === '--unset-all' ? context.probe : context.run;
      await git(['config', '-f', file, ...edit], { env });
    }
  };
  if (!isolated) {
    await change(configFile);
    return;
  }

  const dir = await mkdtemp(join(dirname(configFile), 'config-'));
  const copy = join(dir, 'config');
  try {
    // Leaves a link one: jobs may read this file, but not what is behind a link.
    await cp(configFile, copy);
    await change(copy);
    await rename(copy, configFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Keeps a file as a job left it, for the owner to look at. The job can have put
 * a folder where the copy goes: the repair goes on without it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {RepairInput} input - Where the copy goes
 * @param {string} name - What the file is
 * @param {string | null} text - What it held
 * @returns {Promise<void>}
 */
const keepEvidence = async ({ log }, { evidenceDir }, name, text) => {
  try {
    await writeFileAtomic(join(evidenceDir, `${name}.polluted`), text ?? '');
  } catch (error) {
    log.warn({ err: error, evidenceDir }, `could not keep ${name}.polluted`);
  }
};

/**
 * Puts the protected keys of a config file back, and keeps a copy of the file
 * as the job left it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {RepairInput & { commonDir: string }} input - The repository and where
 * the copy goes
 * @param {string} name - The file's name in the git dir
 * @param {{ before: GitConfigPair[], now: GitConfigPair[] }} keys - The
 * protected keys before the job and now
 * @returns {Promise<void>}
 */
const restoreKeys = async (context, input, name, { before, now }) => {
  const configFile = join(input.commonDir, name);
  const polluted = await readTextFile(configFile);
  await keepEvidence(context, input, `git-${name}`, polluted);

  const changed = new Set(now.map(([key]) => key));
  await editConfig(context, configFile, [
    ...[...changed].map(key => ['--unset-all', key]),
    ...before.map(([key, value]) => ['--add', key, value]),
  ]);
};

/**
 * Restores protected config keys a job changed (a test that ran `git config`
 * with an inherited GIT_DIR).
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {RepairInput & { commonDir: string, snapshot: GuardSnapshot }} input
 * - The repository and its snapshot
 * @returns {Promise<string | null>} What was repaired, or null when nothing
 * changed
 */
const restoreConfig = async (context, input) => {
  const { commonDir, snapshot } = input;
  const config = await protectedConfig(context, join(commonDir, 'config'));
  const forWorktree = await worktreeConfig(context, commonDir);
  let changed = false;
  for (const { name, before, now } of [
    { name: 'config', before: snapshot.config, now: config },
    {
      name: 'config.worktree',
      before: snapshot.worktreeConfig,
      now: forWorktree,
    },
  ]) {
    if (before && now && !isDeepStrictEqual(now, before)) {
      await restoreKeys(context, input, name, { before, now });
      changed = true;
    }
  }

  if (!changed) {
    return null;
  }

  context.log.warn(
    { commonDir },
    'job changed the shared git config; restored'
  );

  return 'the shared repository config was changed by this job and has been restored';
};

/**
 * Restores full history a job took away with a shallow fetch through the shared
 * object store.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {RepairInput & { commonDir: string, snapshot: GuardSnapshot }} input
 * - The repository and its snapshot
 * @returns {Promise<string | null>} What was found and done, or null when the
 * history is intact
 */
const restoreHistory = async (context, input) => {
  const shallowFile = join(input.commonDir, 'shallow');
  const shallowNow = await pathExists(shallowFile);
  if (input.snapshot.shallow || !shallowNow) {
    return null;
  }

  const shallow = await readShallow(input.commonDir);
  await keepEvidence(context, input, 'shallow', shallow);
  context.log.warn(
    { commonDir: input.commonDir },
    'job made the shared repository shallow'
  );

  if (!input.remote) {
    return `the project repository was made shallow by this job, so its history is cut: ${OWN_GIT} says how to get it back`;
  }

  // The job's login is not at hand here. Without it, this works for a public
  // project, and the next fetch with the login does it for the others.
  await fetchBranches(context, dirname(input.commonDir), {}).catch(() => {});
  const cut = await pathExists(shallowFile);

  return cut
    ? 'the shared repository was made shallow by this job: the next fetch of this project tries to restore its full history'
    : 'the shared repository was made shallow by this job and full history has been restored';
};

/**
 * Restores what a job changed in the shared repository: protected config keys
 * and full history. Copies of the polluted files are kept in `evidenceDir`.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {RepairInput} input - The repository, its snapshot and where evidence
 * goes
 * @returns {Promise<string[]>} What was found and repaired
 */
export const repairRepo = async (context, input) => {
  const { commonDir, snapshot } = input;
  if (!commonDir || !snapshot) {
    return [];
  }

  const guarded = { ...input, commonDir, snapshot };
  const config = await restoreConfig(context, guarded);
  const history = await restoreHistory(context, guarded);

  return [config, history].filter(finding => finding !== null);
};

/**
 * @param {string} path - What someone else may have put there
 * @param {string} repoDir - The clone's folder
 * @returns {PermanentJobError} Why no job can use the clone
 */
const notOurs = (path, repoDir) =>
  new PermanentJobError(
    `${path} is missing, a link or another user's, so jobs cannot use this clone. Move ${repoDir} away, ` +
      `and the next job makes a new one. Branches that were never pushed are only in the old one, where no Git is safe: ${OWN_GIT}`
  );

/**
 * Deletes the copy of a config that `editConfig` left when it was cut off. What
 * is not the daemon's own closed folder may be a job's, and stays as it is.
 *
 * @param {string} path - The copy's folder
 * @returns {Promise<void>}
 */
const dropCopy = async path => {
  const info = await lstat(path);
  if (
    info.isDirectory() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o777) === 0o700
  ) {
    await rm(path, { recursive: true, force: true });
  }
};

/**
 * Closes a clone's config. One that `sudo git config` left as root's becomes
 * the daemon's, unless it has a second name.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} configFile - The config
 * @returns {Promise<boolean>} False when it is not the daemon's own
 */
const closeConfig = async (context, configFile) => {
  const ours = await chmodIfAllowed(configFile, 0o640);
  const info = await lstat(configFile).catch(() => null);
  if (ours || !info?.isFile() || info.uid !== 0 || info.nlink !== 1) {
    return ours;
  }

  const readable = await isAccessible(configFile, constants.R_OK);
  if (!readable) {
    return false;
  }

  await editConfig(context, configFile, []);
  const taken = await chmodIfAllowed(configFile, 0o640);

  return taken;
};

/**
 * Isolated, agents write objects and refs into the shared clone but must not
 * change its config, hooks or info (attributes): those are what git executes.
 * The clone's git dir is sticky, so its daemon-owned files cannot be replaced
 * either. A clone made before isolation was turned on is opened to the group
 * once.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} commonDir - The clone's git dir
 * @returns {Promise<void>}
 * @throws {PermanentJobError} When its config is not the daemon's own
 */
export const lockDown = async (context, commonDir) => {
  const configFile = join(commonDir, 'config');
  // First: a changed config keeps the mode it has.
  const ours = await closeConfig(context, configFile);
  if (!ours) {
    throw notOurs(configFile, dirname(commonDir));
  }
  const folder = await lstat(commonDir);
  const locked = Boolean(folder.mode & 0o1000);
  const read = ['--default', '', '--get', 'core.sharedRepository'];
  const shared = await context.probe(['config', '-f', configFile, ...read], {
    env: context.env,
  });
  // Git can also fail to answer. Jobs work in a clone that is locked down, and
  // sharing it again would shut them out meanwhile. The sticky bit alone does
  // not say that it was ever shared.
  if (shared === null ? !locked : shared.trim() !== 'group') {
    const names = await readdir(commonDir);
    for (const name of names.filter(entry => !CLOSED.includes(entry))) {
      if (name.startsWith('config-')) {
        await dropCopy(join(commonDir, name));
        // A file project's pull keeps its own index in a folder that stays
        // the daemon's alone.
      } else if (!name.startsWith(SNAPSHOT_INDEX_PREFIX)) {
        await shareClosed(join(commonDir, name));
      }
    }
    // Last: if this is cut off, the next try shares all of it again.
    await editConfig(context, configFile, [['core.sharedRepository', 'group']]);
  }

  // A sparse checkout from before isolation can have left it on. Git would
  // then take settings from files in the worktrees that an agent can write.
  const own = await context.probe(
    ['config', '-f', configFile, WORKTREE_CONFIG],
    { env: context.env }
  );
  if (own !== null) {
    await editConfig(context, configFile, [['--unset-all', WORKTREE_CONFIG]]);
  }

  if (!locked) {
    // Puts a new file in its place.
    await editConfig(context, configFile, []);
  }

  for (const name of ['hooks', 'info']) {
    const dir = join(commonDir, name);
    // Where one is missing, a job could add its own.
    await mkdir(dir, { mode: 0o750 }).catch(error => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
    const closed = await chmodIfAllowed(dir, 0o750);
    if (!closed) {
      continue;
    }

    const entries = await readdir(dir);
    for (const entry of entries) {
      // The group gets what the owner has, but never writes. A hook without
      // the x bit is off, and stays off.
      await chmodIfAllowed(
        join(dir, entry),
        mode => (mode & 0o700) | ((mode & 0o500) >> 3)
      );
    }
  }

  await chmodNoFollow(commonDir, 0o3770);
};

/**
 * What of the config, hooks and info in a git dir other users can write.
 *
 * @param {string} commonDir - The git dir
 * @returns {Promise<string[]>} Their names
 */
const openParts = async commonDir => {
  const open = [];
  for (const name of CLOSED) {
    const info = await stat(join(commonDir, name)).catch(() => null);
    if (info && info.mode & 0o022) {
      open.push(name);
    }
  }

  return open;
};

/**
 * Whether jobs can use a clone without changing what git acts on. `lockDown`
 * sets the sticky bit last.
 *
 * @param {string} repoDir - The clone's folder
 * @returns {Promise<boolean>} False also when there is no clone in it
 */
const isLockedDown = async repoDir => {
  const commonDir = join(repoDir, '.git');
  const folder = await lstat(repoDir);
  const info = await lstat(commonDir).catch(() => null);
  const open = await openParts(commonDir);
  const own = await isOwnList(commonDir);

  return (
    own &&
    info?.uid === process.getuid?.() &&
    Boolean((info?.mode ?? 0) & 0o1000) &&
    !(folder.mode & 0o022) &&
    open.length === 0
  );
};

/**
 * Isolated, closes the folders of clones that are not locked down, before jobs
 * run: else jobs of other projects could change them until their own project's
 * next job, which opens them. One that cannot be closed is named in the log:
 * it must not keep the jobs of all projects from starting.
 *
 * @param {string} reposDir - Where the clones are
 * @param {Pick<WorkspaceContext['log'], 'warn'>} log - The logger
 * @returns {Promise<void>}
 */
export const closeOpenClones = async (reposDir, log) => {
  const names = await readdir(reposDir);
  for (const name of names) {
    const path = join(reposDir, name);
    try {
      const repoDir = await realpath(path);
      const folder = await lstat(repoDir);
      const locked = await isLockedDown(repoDir);
      if (locked || !folder.isDirectory()) {
        continue;
      }

      const ours = await chmodNoFollow(repoDir, current => {
        const mode = current & PERMISSION_BITS;
        // Another mode by now: a job is being prepared in it.
        const open =
          mode === (folder.mode & PERMISSION_BITS) && Boolean(mode & 0o077);
        // Not 0700: a clone deletes leftovers in a folder that was never open.
        return open ? 0o1700 : mode;
      });
      if (!ours) {
        throw new Error("the folder is another user's or cannot be opened");
      }
    } catch (error) {
      log.warn({ path, err: error }, 'could not close a clone to jobs');
    }
  }
};

/**
 * Isolated, closes an existing clone before the daemon's git runs in it, and
 * opens its folder to jobs only then.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} path - The clone's folder, or the owner's link to it: only
 * the daemon can write where it is
 * @returns {Promise<void>}
 * @throws {PermanentJobError} When its git dir or config is not the daemon's own
 */
export const closeClone = async (context, path) => {
  const repoDir = await realpath(path);
  const commonDir = join(repoDir, '.git');
  const locked = await isLockedDown(repoDir);
  // Only a clone that is not locked down yet, as from before the agent user:
  // running jobs lose the clone while it is closed.
  if (!locked) {
    // The folder first: until then a job can put something else in it.
    await chmodNoFollow(repoDir, 0o700);
    const ours = await chmodIfAllowed(commonDir, 0o700);
    if (!ours) {
      throw notOurs(commonDir, repoDir);
    }
  }

  // Before any git, in the closed folder.
  await moveForeign(repoDir);
  await lockDown(context, commonDir);
  await chmodNoFollow(repoDir, 0o750);
};

/**
 * Isolated, a job may run on the operator's own repository only if the agent
 * user cannot change what git executes.
 *
 * @param {Pick<WorkspaceContext, 'env' | 'probe'>} context - Runs git
 * @param {string} commonDir - The repository's git dir
 * @returns {Promise<void>}
 * @throws {PermanentJobError} When other users can change its config, hooks or
 * info, or git takes settings from the worktrees
 * @throws {Error} When git cannot tell
 */
export const assertLockedDown = async (context, commonDir) => {
  const writable = await openParts(commonDir);
  const dir = await stat(commonDir);
  if (dir.mode & 0o022 && !(dir.mode & 0o1000)) {
    writable.push('.');
  }

  if (writable.length > 0) {
    throw new PermanentJobError(
      `${commonDir} lets other users change ${writable.join(', ')}: with executor.agentUser, a project folder's ` +
        'git config, hooks and info must be writable by its owner only (and the git dir sticky if group-writable)'
    );
  }

  const redirect = join(commonDir, 'commondir');
  const redirected = await lstatOrNull(redirect);
  if (redirected) {
    throw new PermanentJobError(
      `${redirect} makes Git take branches and settings from another folder. Git never puts it there. While no job runs, the owner must remove it, after a look (${OWN_GIT})`
    );
  }

  const configFile = join(commonDir, 'config');
  const read = ['--type=bool', '--default', 'false', '--get', WORKTREE_CONFIG];
  const own = await context.probe(['config', '-f', configFile, ...read], {
    env: context.env,
  });
  if (own === null) {
    throw new Error(`git cannot read ${WORKTREE_CONFIG} in ${configFile}`);
  }

  if (own.trim() === 'true') {
    throw new PermanentJobError(
      `${configFile} has ${WORKTREE_CONFIG} on, as after \`git sparse-checkout\`: with executor.agentUser, an agent ` +
        `could then set what the daemon's git runs. Turn it off, which also ends its sparse checkouts: ${OWN_GIT} says how`
    );
  }
};

/**
 * Asks again before git runs in a checkout that a job had: the owner of a
 * project folder can have used `git sparse-checkout` there meanwhile.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Pick<Workspace, 'commonDir'>} workspace - The job's workspace
 * @returns {Promise<void>}
 * @throws {Error} When an agent could set what git runs there
 */
export const assertStillLockedDown = async (context, { commonDir }) => {
  if (context.isolated && commonDir) {
    await assertLockedDown(context, commonDir);
  }
};
