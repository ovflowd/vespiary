/** @import { TestContext } from 'node:test' */
/** @import { CloneReport } from '../types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Workspace, WorkspaceManager } from '../types.d.ts' */

/**
 * @typedef {object} Cloned
 * @property {Awaited<ReturnType<typeof setup>>['deps']} deps
 * @property {CloneReport[]} reports
 * @property {WorkspaceManager} manager
 * @property {() => WorkspaceManager} restart - The manager of a new daemon
 * @property {Project} project
 * @property {string} source - The host's repository
 * @property {(id: string, fields?: object) => Promise<Workspace>} prepare
 * @property {(text: string, file?: string) => Promise<string>} advance
 * @property {string} gitDir
 * @property {string} branch
 * @property {string} tip - The commit a fetch left loose
 * @property {string} mine - A job's commit that only this clone has
 */

/** @import { BootstrapConfig } from '#config/types.d.ts' */

import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { clonesCheck } from '#cli/doctor/clones.mjs';
import { createPaths } from '#core/paths.mjs';
import { git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { addNewBranch } from '../checkouts.mjs';
import { git as daemonGit, workspaceConfig } from '../git.mjs';
import { confirmationFile } from '../merge-work.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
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
  const restart = () =>
    createWorkspaceManager({
      ...deps,
      isolated,
      cloneState: async report => {
        if (report.state !== 'sound') {
          reports.push(report);
        }
      },
    });
  const manager = restart();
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
   * @param {object} [fields] - What else the job says
   * @returns {Promise<Workspace>} Its workspace */
  const prepare = (id, fields) => manager.prepare(job(id, fields), project);
  /** @param {string} text - What the host's new commit holds
   * @param {string} [file] - The file it writes
   * @returns {Promise<string>} Its id */
  const advance = async (text, file = 'README.md') => {
    await mkdir(dirname(join(source, file)), { recursive: true });
    await writeFile(join(source, file), `${text}\n`);
    git(source, ['add', file]);
    git(source, ['commit', '--quiet', '-m', text]);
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

  return {
    deps,
    reports,
    manager,
    restart,
    project,
    source,
    prepare,
    advance,
    gitDir,
    branch,
    tip,
    mine,
  };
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

const modesStopNothing =
  process.getuid?.() === 0 && 'root writes into a closed folder';

/** A merge that stops halfway with nothing damaged: Git cannot write into a
 * closed folder.
 *
 * @param {Cloned} h - The clone
 * @param {() => Promise<unknown>} change - What the host does to `README.md`
 * @returns {Promise<string>} The checkout of the job */
const cutOffMerge = async (h, change) => {
  await h.advance('one', 'sub/keep.txt');
  const { root } = await h.prepare('j3');
  await change();
  await h.advance('changed', 'sub/keep.txt');
  const folder = join(root, 'sub');
  await chmod(folder, 0o555);
  await assert.rejects(h.prepare('j3'));
  await chmod(folder, 0o755);

  return root;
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

      it('lets a fix job check out again what it could not', async t => {
        const h = await cloned(t, isolated);
        const blob = git(h.gitDir, ['rev-parse', `${h.tip}:README.md`]);
        await cut(loose(h.gitDir, blob));

        const workspace = await h.prepare('j3', {
          metadata: { fixBranch: 'main' },
        });

        assert.equal(git(workspace.root, ['rev-parse', 'HEAD']), h.tip);
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
      });

      it('repairs for a resumed job whose base merge meets damage', async t => {
        const h = await cloned(t, isolated);
        const first = await h.prepare('j3');
        const notes = join(first.root, 'notes.txt');
        await writeFile(notes, 'not committed\n');
        await h.advance('three');
        const next = await h.advance('new', 'zz.txt');
        await h.prepare('j4');
        const blob = git(h.gitDir, ['rev-parse', `${next}:zz.txt`]);
        await cut(loose(h.gitDir, blob));

        const workspace = await h.prepare('j3');

        assert.equal(workspace.baseCommit, next);
        assert.equal(workspace.pendingMerge, undefined);
        const merged = await Promise.all(
          ['README.md', 'zz.txt', 'notes.txt'].map(name =>
            readFile(join(workspace.root, name), 'utf8')
          )
        );
        assert.deepEqual(merged, ['three\n', 'new\n', 'not committed\n']);
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
      });

      it('repairs when a finished job takes in the moved target', async t => {
        const h = await cloned(t, isolated);
        const first = await h.prepare('j3');
        const next = await h.advance('three');
        await h.prepare('j4');
        const blob = git(h.gitDir, ['rev-parse', `${next}:README.md`]);
        await cut(loose(h.gitDir, blob));
        const to = { target: next, auth: {} };

        await h.manager.integrateTarget?.(first, job('j3'), h.project, to);

        const file = join(first.root, 'README.md');
        const text = await readFile(file, 'utf8');
        assert.equal(text, 'three\n');
      });

      it('repairs when a resolved merge is looked over again', async t => {
        const h = await cloned(t, isolated);
        const first = await h.prepare('j3');
        await rm(join(first.root, 'README.md'));
        await h.advance('three');
        await h.prepare('j4');
        const resumed = await h.prepare('j3');
        const base = String(resumed.pendingMerge);
        const { scratch } = h.deps.paths.job('j3');
        await mkdir(scratch, { recursive: true });
        await writeFile(join(scratch, confirmationFile(base)), '');
        const blob = git(h.gitDir, ['rev-parse', `${base}:README.md`]);
        await cut(loose(h.gitDir, blob));

        const behind = await h.manager.refreshBase?.(
          resumed,
          job('j3'),
          h.project,
          {}
        );

        assert.equal(behind, null);
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
      });

      it('repairs when earlier work makes way for a fresh start', async t => {
        const h = await cloned(t, isolated);
        const first = await h.prepare('j_3');
        const file = join(first.root, 'README.md');
        await writeFile(file, 'draft\n');
        const blob = git(h.gitDir, ['rev-parse', `${h.tip}:README.md`]);
        await cut(loose(h.gitDir, blob));
        const unfinished = {
          id: 'j_3',
          node: 'a',
          fresh: true,
          reason: 'cancelled',
        };

        await h.prepare('j_3', { kind: 'agent', metadata: { unfinished } });

        const text = await readFile(file, 'utf8');
        assert.equal(text, 'two\n');
        const jobDir = h.deps.paths.job('j_3').dir;
        const names = await readdir(jobDir, { recursive: true });
        const drafts = await Promise.all(
          names
            .filter(name => name.endsWith(join('files', 'README.md')))
            .map(name => readFile(join(jobDir, name), 'utf8'))
        );
        assert.ok(drafts.includes('draft\n'));
        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
      });

      it(
        'closes an open clone before it repairs it',
        { skip: !isolated && 'only an isolated node closes its clones' },
        async t => {
          const h = await cloned(t, isolated);
          const config = join(h.gitDir, 'config');
          // As a clone from before the agent user, which jobs can write.
          await chmod(h.gitDir, 0o770);
          await chmod(config, 0o660);
          await cut(loose(h.gitDir, h.tip));
          // The repair fails, so no later step closes the clone instead.
          await rename(h.source, `${h.source}.away`);
          const manager = h.restart();

          await assert.rejects(
            manager.prepare(job('j3'), h.project),
            /git fetch failed/
          );

          await rename(`${h.source}.away`, h.source);
          const file = await stat(config);
          assert.equal(file.mode & 0o022, 0);
          const folder = await stat(h.gitDir);
          assert.ok(folder.mode & 0o1000);
        }
      );

      it('repairs a broken ref with a line break in its name', async t => {
        const h = await cloned(t, isolated);
        await writeFile(join(h.gitDir, 'refs', 'heads', 'a\nb'), '');
        const manager = h.restart();

        await manager.prepare(job('j3'), h.project);

        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
        const moved = await movedAside(h.gitDir);
        assert.ok(moved.includes('refs/heads/a\nb'));
      });

      it('repairs what no job reads, as doctor says', async t => {
        const h = await cloned(t, isolated);
        await cut(loose(h.gitDir, h.mine));

        // The daemon that cloned already looked.
        await h.prepare('j3');
        assert.equal(h.reports.length, 0);
        const manager = h.restart();
        await manager.prepare(job('j3'), h.project);
        await h.advance('three');
        await manager.prepare(job('j4'), h.project);

        assert.deepEqual(
          h.reports.map(report => report.state),
          ['repaired']
        );
        assert.match(String(h.reports[0].text), new RegExp(h.branch));
        const check = await clonesCheck(
          /** @type {BootstrapConfig} */ ({ home: h.deps.paths.home })
        );
        assert.equal(check.status, 'ok');
        // The job whose commit is lost fails alone, and holds no other back.
        await assert.rejects(
          manager.prepare(job('j2'), h.project),
          error => /** @type {Error} */ (error).name !== 'DamagedCloneError'
        );
        await manager.prepare(job('j5'), h.project);
        assert.equal(h.reports.length, 1);
      });

      it(
        'puts back a cut off merge where a file became a folder',
        { skip: modesStopNothing },
        async t => {
          const h = await cloned(t, isolated);
          await cutOffMerge(h, async () => {
            await rm(join(h.source, 'README.md'));
            await h.advance('page', 'README.md/page');
          });

          const workspace = await h.prepare('j3');

          const merged = await Promise.all(
            ['README.md/page', 'sub/keep.txt'].map(name =>
              readFile(join(workspace.root, name), 'utf8')
            )
          );
          assert.deepEqual(merged, ['page\n', 'changed\n']);
        }
      );

      it(
        'keeps an ignored file in the way of a cut off merge',
        { skip: modesStopNothing },
        async t => {
          const h = await cloned(t, isolated);
          await h.advance('*.env', '.gitignore');
          const root = await cutOffMerge(h, async () => {
            await rm(join(h.source, 'README.md'));
            await h.advance('page', 'README.md/page');
          });
          const ignored = join(root, 'README.md', 'local.env');
          await writeFile(ignored, 'ignored\n');

          await assert.rejects(h.prepare('j3'), /overwrite ignored work/);

          const text = await readFile(ignored, 'utf8');
          assert.equal(text, 'ignored\n');
          // With the file out of the way, the same job goes on.
          await rm(ignored);
          await h.prepare('j3');
          const page = await readFile(join(root, 'README.md', 'page'), 'utf8');
          assert.equal(page, 'page\n');
        }
      );

      it(
        'leaves what changed after a merge was cut off',
        { skip: modesStopNothing },
        async t => {
          const h = await cloned(t, isolated);
          const root = await cutOffMerge(h, () => h.advance('changed'));
          const file = join(root, 'README.md');
          await writeFile(file, 'edited since\n');

          await assert.rejects(h.prepare('j3'));
          await assert.rejects(h.prepare('j3'));

          const text = await readFile(file, 'utf8');
          assert.equal(text, 'edited since\n');
        }
      );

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

describe('a checkout of a new branch that fails', () => {
  it('keeps a branch that was there before it', async t => {
    const { source, deps } = await setup(t);
    const context = createWorkspaceContext(deps);
    const head = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'taken']);
    const request = /** @type {Parameters<typeof addNewBranch>[1]} */ (
      /** @type {unknown} */ ({
        repoDir: source,
        commonDir: join(source, '.git'),
        worktree: join(deps.paths.home, 'checkout'),
      })
    );

    await assert.rejects(
      addNewBranch(context, request, 'taken', head),
      /already exists/
    );

    assert.equal(git(source, ['rev-parse', 'taken']), head);
  });
});
