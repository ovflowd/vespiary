/** @import { Job, Project } from '#services/models.d.ts' */
/** @import { Workspace, WorkspaceManager } from '../workspace-types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { finalizeWorkspace } from '../finalize.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { jailHome, jailJob } from './fixtures/jail-home.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput, WorkspaceContext } from '../types.d.ts' */

/**
 * A job in a checkout of a folder of the owner, which also has a tag and a branch
 * that is nobody's. Whatever ref the daemon is about to write in the checkout's
 * own Git folder, the job has put `ref` there before.
 *
 * @param {TestContext} t - Cleanup
 * @param {string} ref - The tag or the branch
 * @returns {Promise<{ job: Job; prepare: () => Promise<Workspace>; workspace: Workspace; context: WorkspaceContext; written: string[]; refs: () => string; home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; project: Project; manager: WorkspaceManager; } | null>}
 */
const jobIn = async (t, ref) => {
  const h = await jailHome(t);
  if (!h) {
    return null;
  }
  git(h.root, ['branch', 'free']);
  git(h.root, ['update-ref', 'refs/tags/kept', 'HEAD']);
  const project = /** @type {typeof h.project} */ ({
    ...h.project,
    id: 'p_folder',
    name: 'folder',
    sourceKind: 'path',
    source: h.root,
  });
  const job = jailJob('j_work', { kind: 'agent', baseRef: 'main' });
  /**
   * Starts the job, or starts it again.
   * @returns {Promise<Workspace>}
   */
  const prepare = () => h.manager.prepare(job, project);
  const workspace = await prepare();
  const real = createWorkspaceContext(h.deps);
  /** @type {string[]} */
  const written = [];
  const context = /** @type {WorkspaceContext} */ ({
    ...real,
    run: async (args, options) => {
      const name = args.find(arg => arg.startsWith('refs/worktree/'));
      if (args.includes('update-ref') && name) {
        const file = join(String(workspace.gitDir), name);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, `ref: ${ref}\n`);
        written.push(name.replace(/[0-9a-f]{40}$/, '<id>'));
      }
      const out = await real.run(args, options);
      return out;
    },
  });
  /** @returns {string} Where the owner's refs are */
  const refs = () =>
    git(h.root, ['for-each-ref', 'refs/heads/free', 'refs/tags']);

  return { ...h, job, prepare, workspace, context, written, refs };
};

for (const ref of ['refs/heads/free', 'refs/tags/kept']) {
  it(`does not follow a job to ${ref} when it keeps work that it refuses`, async t => {
    const p = await jobIn(t, ref);
    if (!p) {
      return;
    }
    const before = p.refs();
    const head = join(String(p.workspace.gitDir), 'HEAD');
    await writeFile(head, 'ref: refs/heads/main\n');
    await writeFile(join(p.workspace.root, 'file'), 'work\n');
    const input = /** @type {FinalizeInput} */ (
      /** @type {unknown} */ ({
        workspace: p.workspace,
        job: p.job,
        gitUser: { name: 'Vespiary', email: 'v@example.com' },
        signing: null,
        push: false,
      })
    );
    const { error, kept } = await finalizeWorkspace(p.context, input);
    assert.match(String(error), /the job left its checkout on/);
    assert.match(String(kept), /^refs\/vespiary\//);
    assert.deepEqual(p.written, [
      'refs/worktree/vespiary-index/<id>',
      'refs/worktree/vespiary/<id>',
    ]);
    assert.equal(p.refs(), before);
  });

  it(`does not follow a job to ${ref} when it merges a base that moved`, async t => {
    const p = await jobIn(t, ref);
    if (!p) {
      return;
    }
    const before = p.refs();
    const { root } = p.workspace;
    for (const [dir, text] of [
      [root, 'of the job\n'],
      [p.root, 'of the owner\n'],
    ]) {
      await writeFile(join(dir, 'README.md'), text);
      git(dir, ['commit', '-qam', text.trim()]);
    }
    const file = join(String(p.workspace.gitDir), 'AUTO_MERGE');
    await writeFile(file, `ref: ${ref}\n`);
    const { pendingMerge } = await p.prepare();
    assert.ok(pendingMerge);
    assert.equal(git(root, ['cat-file', '-t', 'AUTO_MERGE']), 'tree');
    assert.equal(p.refs(), before);
  });
}
