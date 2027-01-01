/** @import { TestContext } from 'node:test' */
/** @import { CloneReport } from '../types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Workspace } from '../types.d.ts' */

/**
 * @typedef {object} Cloned
 * @property {Awaited<ReturnType<typeof setup>>['deps']} deps
 * @property {CloneReport[]} reports
 * @property {(id: string) => Promise<Workspace>} prepare
 * @property {(text: string) => Promise<string>} advance
 * @property {string} gitDir
 * @property {string} branch
 * @property {string} tip - The commit a fetch left loose
 * @property {string} mine - A job's commit that only this clone has
 */

import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  readdir,
  readFile,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';
import { git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { git as daemonGit, workspaceConfig } from '../git.mjs';
import { createWorkspaceManager } from '../workspace.mjs';
import { job, setup } from './workspace-fixture.mjs';

/**
 * A full clone that a job has a commit in, which only this node has.
 *
 * @param {TestContext} t - Cleanup scope
 * @param {boolean} isolated - Run Git in the test jail
 * @returns {Promise<Cloned>} The clone, its jobs and what was reported
 */
const cloned = async (t, isolated) => {
  const { source, deps } = await setup(t, isolated);
  /** @type {CloneReport[]} */
  const reports = [];
  const manager = createWorkspaceManager({
    ...deps,
    isolated,
    cloneState: async report => {
      if (report.state !== 'sound') {
        reports.push(report);
      }
    },
  });
  const project = /** @type {Project} */ (
    /** @type {unknown} */ ({
      id: 'p_demo',
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      providerOverrides: { clone: 'full' },
    })
  );
  /** @param {string} id - Job
   * @returns {Promise<Workspace>} Its workspace */
  const prepare = id => manager.prepare(job(id), project);
  /** @param {string} text - What the host's new commit holds
   * @returns {Promise<string>} Its id */
  const advance = async text => {
    await writeFile(join(source, 'README.md'), `${text}\n`);
    git(source, ['commit', '--quiet', '-am', text]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  await prepare('j1');
  const tip = await advance('two');
  const workspace = await prepare('j2');
  await writeFile(join(workspace.root, 'mine.txt'), 'only here\n');
  git(workspace.root, ['add', 'mine.txt']);
  git(workspace.root, ['commit', '--quiet', '-m', 'mine']);
  const mine = git(workspace.root, ['rev-parse', 'HEAD']);
  const gitDir = join(deps.paths.repo('demo'), '.git');
  const branch = String(workspace.branch);

  return { deps, reports, prepare, advance, gitDir, branch, tip, mine };
};

/** @param {string} gitDir - The clone
 * @param {string} id - A loose object
 * @returns {string} Its file */
const loose = (gitDir, id) =>
  join(gitDir, 'objects', id.slice(0, 2), id.slice(2));

/** @param {string} path - A file that a crash left empty or cut off
 * @param {number} [size] - What is left of it */
const cut = async (path, size = 0) => {
  await chmod(path, 0o600);
  await truncate(path, size);
};

/** @param {string} gitDir - The clone
 * @returns {Promise<string[]>} What a repair moved out of it */
const movedAside = async gitDir => {
  const folder = join(gitDir, '..');
  const names = await readdir(folder);
  const kept = names.filter(name => name.startsWith('removed-damaged-'));
  const lists = await Promise.all(
    kept.map(name => readdir(join(folder, name), { recursive: true }))
  );

  return lists.flat();
};

const noJail = await (async () => {
  await using probe = await tempDirectory('vespiary-repair-probe-');
  const problem = await sandboxProblem(createPaths(probe.path));
  return problem ?? false;
})();

for (const isolated of [false, true]) {
  const title = `a damaged clone${isolated ? ' of an isolated node' : ''}`;
  describe(
    title,
    {
      skip: isolated && noJail,
    },
    () => {
      it('has Git write objects and refs to the disk', async t => {
        const h = await cloned(t, isolated);
        const env = {
          ...h.deps.env,
          GIT_DIR: h.gitDir,
          GIT_COMMON_DIR: h.gitDir,
        };
        const at = { cwd: join(h.gitDir, '..'), env };

        const daemon = await daemonGit(['config', '--get', 'core.fsync'], at);

        assert.equal(daemon, 'all\n');
        const agents = Object.fromEntries(workspaceConfig(h.gitDir, true));
        assert.equal(agents['core.fsync'], 'all');
      });

      it('loses an empty object and fetches what it held again', async t => {
        const h = await cloned(t, isolated);
        await cut(loose(h.gitDir, h.tip));
        const next = await h.advance('three');

        const workspace = await h.prepare('j3');

        assert.equal(git(workspace.root, ['rev-parse', 'HEAD']), next);
        assert.equal(git(h.gitDir, ['rev-parse', h.branch]), h.mine);
        assert.equal(git(h.gitDir, ['cat-file', '-t', h.tip]), 'commit');
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
        const moved = await movedAside(h.gitDir);
        assert.ok(
          moved.includes(`objects/${h.tip.slice(0, 2)}/${h.tip.slice(2)}`)
        );
      });

      it('fetches again a file that only the checkout reads', async t => {
        const h = await cloned(t, isolated);
        const blob = git(h.gitDir, ['rev-parse', `${h.tip}:README.md`]);
        await cut(loose(h.gitDir, blob));

        const workspace = await h.prepare('j3');

        const file = join(workspace.root, 'README.md');
        const text = await readFile(file, 'utf8');
        assert.equal(text, 'two\n');
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
      });

      it('moves a cut off pack away and downloads its objects', async t => {
        const h = await cloned(t, isolated);
        const names = await readdir(join(h.gitDir, 'objects', 'pack'));
        const pack = String(names.find(name => name.endsWith('.pack')));
        await cut(join(h.gitDir, 'objects', 'pack', pack), 40);
        const next = await h.advance('three');

        const workspace = await h.prepare('j3');

        assert.equal(git(workspace.root, ['rev-parse', 'HEAD']), next);
        git(h.gitDir, ['fsck', '--connectivity-only']);
        const moved = await movedAside(h.gitDir);
        assert.ok(moved.includes(`objects/pack/${pack}`));
      });

      it('finds a cut off pack before anything needs it', async t => {
        const h = await cloned(t, isolated);
        const names = await readdir(join(h.gitDir, 'objects', 'pack'));
        const pack = String(names.find(name => name.endsWith('.pack')));
        await cut(join(h.gitDir, 'objects', 'pack', pack), 40);

        await h.prepare('j3');

        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
        git(h.gitDir, ['fsck', '--connectivity-only']);
      });

      it('reads only the end of a long log to bring a branch back', async t => {
        const h = await cloned(t, isolated);
        const log = join(h.gitDir, 'logs', 'refs', 'heads', h.branch);
        const text = await readFile(log, 'utf8');
        await writeFile(log, `${'a\n'.repeat(100_000)}${text}`);
        await cut(join(h.gitDir, 'refs', 'heads', h.branch));
        await cut(loose(h.gitDir, h.tip));
        await h.advance('three');

        await h.prepare('j3');

        assert.equal(git(h.gitDir, ['rev-parse', h.branch]), h.mine);
      });

      it('brings an empty branch back from its log', async t => {
        const h = await cloned(t, isolated);
        await cut(join(h.gitDir, 'refs', 'heads', h.branch));
        await cut(loose(h.gitDir, h.tip));
        await h.advance('three');

        await h.prepare('j3');

        assert.equal(git(h.gitDir, ['rev-parse', h.branch]), h.mine);
      });

      it('keeps everything and says so when it cannot repair it', async t => {
        const h = await cloned(t, isolated);
        await appendFile(join(h.gitDir, 'packed-refs'), 'cut off');
        await h.advance('three');

        await assert.rejects(h.prepare('j3'), {
          name: 'DamagedCloneError',
          message: /could not be repaired/,
        });

        assert.deepEqual(
          h.reports.map(report => report.state),
          ['damaged']
        );
        const object = await stat(loose(h.gitDir, h.mine));
        assert.ok(object.size > 0);
      });
    }
  );
}
