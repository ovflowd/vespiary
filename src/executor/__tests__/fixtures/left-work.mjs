/** @import { Project } from '#services/models.d.ts' */
/** @import { Workspace, FinalizeResult, WorkspaceManager } from '#executor/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { git } from '#test/executor.mjs';

import { jailHome, jailJob } from './jail-home.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput, GitConfigPair } from '#executor/types.d.ts' */

/**
 * A job that left a file in a checkout of a folder of the owner. That folder's
 * repository has another one in it, as for a submodule.
 *
 * @param {TestContext} t - Cleanup
 * @param {{ branch?: string }} [options] - The branch that the job was given
 * @returns {Promise<{ common: string; other: string; project: Project; workspace: Workspace; prepare: () => Promise<Workspace>; finalize: (signing: GitConfigPair[] | null) => Promise<FinalizeResult>; home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; manager: WorkspaceManager; } | null>}
 */
export const leftWork = async (t, { branch } = {}) => {
  const h = await jailHome(t);
  if (!h) {
    return null;
  }
  const common = join(h.root, '.git');
  const other = join(common, 'modules/other');
  await mkdir(join(other, 'hooks'), { recursive: true });
  git(other, ['init', '-q', '--bare', '.']);
  await writeFile(join(other, 'hooks/post-checkout'), '#!/bin/sh\n', {
    mode: 0o755,
  });
  const first = git(h.root, ['rev-parse', 'HEAD']);
  git(h.root, ['pack-refs', '--all']);
  git(h.root, ['commit', '-q', '--allow-empty', '-m', 'second']);
  git(h.root, ['push', '-q', other, 'HEAD:refs/heads/main']);
  git(h.root, ['branch', 'free']);

  const project = /** @type {typeof h.project} */ ({
    ...h.project,
    id: 'p_folder',
    name: 'folder',
    sourceKind: 'path',
    source: h.root,
  });
  const job = jailJob('j_work', { branch: branch ?? null });
  /**
   * Starts the job, or starts it again.
   * @returns {Promise<Workspace>}
   */
  const prepare = () => h.manager.prepare(job, project);
  const workspace = await prepare();
  await writeFile(join(workspace.root, 'file'), 'work\n');
  const messagePath = join(h.home, 'message');
  // As a message it can also name a commit, and as a hook it is a script.
  await writeFile(messagePath, `${first}\n\necho text of the job\n`);
  /**
   * @param {GitConfigPair[] | null} signing - How to sign
   * @returns {Promise<FinalizeResult>}
   */
  const finalize = signing =>
    h.manager.finalize(
      /** @type {FinalizeInput} */ (
        /** @type {unknown} */ ({
          workspace,
          job,
          gitUser: { name: 'Vespiary', email: 'v@example.com' },
          signing,
          messagePath,
          push: false,
        })
      )
    );

  return { ...h, common, other, project, workspace, prepare, finalize };
};

/** @typedef {NonNullable<Awaited<ReturnType<typeof leftWork>>>} Work */

/**
 * Lets Git sign with a key of its own.
 *
 * @param {Work} work - What a job left
 * @returns {Promise<GitConfigPair[]>} The settings
 */
export const gitSigns = async ({ common }) => {
  // Where the jail shows it.
  const key = join(common, 'objects/key');
  execFileSync('ssh-keygen', ['-qt', 'ed25519', '-N', '', '-f', key]);
  return /** @type {GitConfigPair[]} */ ([
    ['commit.gpgSign', 'true'],
    ['gpg.format', 'ssh'],
    ['user.signingKey', key],
  ]);
};
