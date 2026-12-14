import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { pathExists, readTextFile, writeFileAtomic } from '#core/fs.mjs';

import { GIT_TIMEOUTS, PROTECTED_CONFIG } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow, shareTree } from './files.mjs';

/**
 * @import {
 *   GitConfigPair,
 *   GuardSnapshot,
 *   RepairInput,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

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
  const shallow = await pathExists(join(commonDir, 'shallow'));

  return { config, shallow };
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
  const { env } = context;
  const configFile = join(input.commonDir, 'config');
  const current = await protectedConfig(context, configFile);
  if (isDeepStrictEqual(current, input.snapshot.config)) {
    return null;
  }

  const polluted = await readTextFile(configFile);
  await writeFileAtomic(
    join(input.evidenceDir, 'git-config.polluted'),
    polluted ?? ''
  );

  for (const key of new Set(current.map(([name]) => name))) {
    await context.probe(['config', '-f', configFile, '--unset-all', key], {
      env,
    });
  }

  for (const [key, value] of input.snapshot.config) {
    await context.run(['config', '-f', configFile, '--add', key, value], {
      env,
    });
  }

  context.log.warn(
    { commonDir: input.commonDir },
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

  const shallow = await readTextFile(shallowFile);
  await writeFileAtomic(
    join(input.evidenceDir, 'shallow.polluted'),
    shallow ?? ''
  );
  context.log.warn(
    { commonDir: input.commonDir },
    'job made the shared repository shallow'
  );

  if (!input.remote) {
    return 'the project repository was made shallow by this job: run git fetch --unshallow there';
  }

  const fixed = await context.probe(
    ['fetch', '--quiet', '--unshallow', 'origin'],
    context.at(dirname(input.commonDir), GIT_TIMEOUTS.unshallow)
  );

  return fixed === null
    ? 'the shared repository was made shallow by this job and could not be restored (git fetch --unshallow failed)'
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
 * Isolated, agents write objects and refs into the shared clone but must not
 * change its config, hooks or info (attributes): those are what git executes.
 * The clone's git dir is sticky, so its daemon-owned files cannot be replaced
 * either. A clone made before isolation was turned on is opened to the group
 * once.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} commonDir - The clone's git dir
 * @returns {Promise<void>}
 */
export const lockDown = async (context, commonDir) => {
  const configFile = join(commonDir, 'config');
  const shared = await context.probe(
    ['config', '-f', configFile, 'core.sharedRepository'],
    { env: context.env }
  );
  if (shared?.trim() !== 'group') {
    await context.run(
      ['config', '-f', configFile, 'core.sharedRepository', 'group'],
      { env: context.env }
    );
    await shareTree(commonDir);
  }

  await chmodNoFollow(commonDir, 0o3770);
  await chmodNoFollow(configFile, 0o640);

  for (const dir of ['hooks', 'info']) {
    await chmodNoFollow(join(commonDir, dir), 0o750);
  }
};

/**
 * Isolated, a job may run on the operator's own repository only if the agent
 * user cannot change what git executes.
 *
 * @param {string} commonDir - The repository's git dir
 * @returns {Promise<void>}
 * @throws {PermanentJobError} When other users can change its config, hooks or
 * info
 */
export const assertLockedDown = async commonDir => {
  const writable = [];
  for (const name of ['config', 'hooks', 'info']) {
    const info = await stat(join(commonDir, name)).catch(() => null);
    if (info && info.mode & 0o022) {
      writable.push(name);
    }
  }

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
};
