import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PRIVATE_KEY,
  TEST_COMMIT,
} from '#test/remote.mjs';
import { createTestServices } from '#test/services.mjs';

import { fingerprintOf } from '../credentials.mjs';
import { createSourceGit } from '../git.mjs';
import {
  browseRemote,
  pinRemoteKey,
  projectRemote,
  refreshSnapshot,
  scanRemoteKeys,
} from '../manager.mjs';
import { settleWrites } from '../write-back.mjs';
import { proposeWrite } from '../write-proposal.mjs';

/** @import * as WriteBackModule from '../write-back.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { SourcesDeps, SourceWrite } from '../types.d.ts' */

const git = createSourceGit();
const FINGERPRINT = fingerprintOf(String(FAKE_HOST_KEY.split(' ')[1]));

describe('sources manager', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  /** @type {Awaited<ReturnType<typeof createFakeRemote>>} */
  let server;
  /** @type {SourcesDeps} */
  let deps;

  beforeEach(async () => {
    t = await createTestServices();
    server = await createFakeRemote();
    deps = {
      services: t.services,
      paths: t.paths,
      tools: server.tools,
      git,
      clock: t.clock,
      log: createLogger({ level: 'silent' }),
      nodeId: t.nodeId,
    };
    await mkdir(join(server.dir, 'www'));
    await writeFile(join(server.dir, 'www', 'index.html'), 'v1\n');
    await t.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
  });
  afterEach(async () => {
    await server[Symbol.asyncDispose]();
    await t.cleanup();
  });

  /**
   * Create the site project independently of snapshot setup.
   *
   * @returns {Promise<Project>}
   */
  const createSiteProject = () =>
    t.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
    });

  /**
   * Pins the fake server's key, as an admin who checked the fingerprint.
   *
   * @returns {Promise<void>}
   */
  const pin = async () => {
    await pinRemoteKey(deps, 'web', { fingerprint: FINGERPRINT, by: 'me' });
  };

  /**
   * A job: a commit changing index.html on its own branch of the snapshot,
   * and the write it proposes.
   *
   * @param {Project} project - The project
   * @param {string} base - The snapshot commit it starts from
   * @param {{ id: string, text: string }} change - The branch suffix and
   * the new content
   * @param {{ deps: SourcesDeps, propose: typeof proposeWrite }} [node] - The
   * node the job ran on, and its write-back module
   * @returns {Promise<SourceWrite>} The write
   */
  const proposeJob = async (
    project,
    base,
    { id, text },
    node = { deps, propose: proposeWrite }
  ) => {
    const repoDir = t.paths.repo(project.name);
    const worktree = join(t.paths.home, `wt-${id}`);
    await git.run(['worktree', 'add', '-b', `vespiary/${id}`, worktree, base], {
      cwd: repoDir,
    });
    await writeFile(join(worktree, 'index.html'), text);
    await git.run([...TEST_COMMIT, 'commit', '-qam', id], { cwd: worktree });
    const head = await git.run(['rev-parse', 'HEAD'], { cwd: worktree });
    const queued = await t.services.queue.enqueue(
      { project: project.name, title: id, prompt: 'p' },
      { by: 'test' }
    );
    const write = await node.propose(node.deps, {
      project,
      jobId: queued.id,
      title: id,
      baseCommit: base,
      headCommit: head.trim(),
    });
    assert.ok(write);

    return write;
  };

  /**
   * Approves a write's approval.
   *
   * @param {SourceWrite} write - The write
   * @returns {Promise<void>}
   */
  const approve = async write => {
    const approval = await t.services.approvals.get(String(write.approvalId));
    await t.services.approvals.decide(approval.ref, {
      approve: true,
      by: 'me',
      via: 'web',
      roles: ['owner'],
    });
  };

  it('scans host keys and pins only a fingerprint the server offers', async () => {
    const keys = await scanRemoteKeys(deps, 'web');
    assert.deepEqual(
      keys.map(key => key.type),
      ['ssh-ed25519', 'ssh-rsa']
    );
    await assert.rejects(
      pinRemoteKey(deps, 'web', { fingerprint: 'SHA256:nope', by: 'me' }),
      /offers no key with fingerprint/
    );
    await assert.rejects(browseRemote(deps, 'web', ''), /pin the host key/);
    await pin();
    const entries = await browseRemote(deps, 'web', 'www');
    assert.deepEqual(entries, [{ name: 'index.html', type: 'file', size: 3 }]);
    await assert.rejects(browseRemote(deps, 'web', '../etc'), /unsafe/);
  });

  it('never pairs a new password with the server from before', async () => {
    const project = await t.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
    });
    const get = t.store.get.bind(t.store);
    const reads = mock.method(
      t.store,
      'get',
      /** @type {typeof get} */ (
        async (sql, params) => {
          const row = await get(sql, params);
          reads.mock.restore();
          await t.services.fileRemotes.update('web', {
            host: 'new.example',
            password: 'for the new server',
          });

          return row;
        }
      )
    );
    const { remote, credentials } = await projectRemote(deps, project);
    assert.deepEqual(
      [remote.host, credentials],
      ['files.example', { privateKey: FAKE_PRIVATE_KEY }]
    );
    const after = await projectRemote(deps, project);
    assert.deepEqual(
      [after.remote.host, after.credentials],
      ['new.example', { password: 'for the new server' }]
    );
  });

  it('writes a job back only after its approval, and never on a denial', async () => {
    await pin();
    const project = await createSiteProject();
    const snapshot = await refreshSnapshot(deps, project);
    const repoDir = t.paths.repo('site');
    const tracked = await readFile(join(repoDir, 'index.html'), 'utf8');
    assert.equal(tracked, 'v1\n');

    /**
     * A job on the first snapshot.
     *
     * @param {string} id - The job's branch suffix
     * @param {string} text - The new content
     * @returns {Promise<SourceWrite>} The write
     */
    const job = (id, text) =>
      proposeJob(project, snapshot.commit, { id, text });

    const denied = await job('j1', 'denied\n');
    const approval = await t.services.approvals.get(String(denied.approvalId));
    // A finish that runs again after a crash, before the job settled.
    const reopened = await proposeWrite(deps, {
      project,
      jobId: denied.jobId,
      title: 'j1',
      baseCommit: denied.baseCommit,
      headCommit: denied.headCommit,
    });
    assert.equal(reopened?.id, denied.id);
    const writes = await t.services.sourceWrites.list({
      projectId: project.id,
    });
    assert.equal(writes.length, 1, 'no second write or approval');
    assert.equal(approval.kind, 'source.write');
    assert.match(approval.summary, /Write back to `web:www` for project site/);
    assert.match(approval.summary, /change: `index\.html`/);
    await assert.rejects(
      t.services.approvals.create({
        kind: 'source.write',
        summary: 'forged',
        requestedBy: 'agent',
      }),
      /reserved for Vespiary/
    );

    const waiting = await settleWrites(deps);
    assert.deepEqual(waiting, [], 'nothing happens while it is pending');
    await t.services.approvals.decide(approval.ref, {
      approve: false,
      by: 'me',
      via: 'web',
      roles: ['owner'],
    });
    const [closed] = await settleWrites(deps);
    assert.equal(closed?.state, 'denied');
    const still = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(still, 'v1\n');

    const approved = await job('j2', 'approved\n');
    const second = await t.services.approvals.get(String(approved.approvalId));
    await t.services.approvals.decide(second.ref, {
      approve: true,
      by: 'me',
      via: 'web',
      roles: ['owner'],
    });
    const [applied] = await settleWrites(deps);
    assert.equal(applied?.state, 'applied');
    const now = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(now, 'approved\n');
    const head = await readFile(join(repoDir, 'index.html'), 'utf8');
    assert.equal(head, 'approved\n', 'the snapshot is pulled again');
    const audit = await t.services.audit.list({
      action: 'source.write.applied',
    });
    assert.equal(audit.length, 1);
    const again = await settleWrites(deps);
    assert.deepEqual(again, [], 'an applied write is never applied twice');

    const elsewhere = await job('j3', 'elsewhere\n');
    await t.services.projects.update('site', { source: 'other' });
    const third = await t.services.approvals.get(String(elsewhere.approvalId));
    await t.services.approvals.decide(third.ref, {
      approve: true,
      by: 'me',
      via: 'web',
      roles: ['owner'],
    });
    const [refused] = await settleWrites(deps);
    assert.equal(refused?.state, 'failed');
    assert.match(String(refused?.error), /changed since the approval/);
    const kept = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(kept, 'approved\n', 'nothing goes to the new folder');
  });

  it('writes nothing for a yes whose way does not count, and does for one with no record', async () => {
    await pin();
    const project = await createSiteProject();
    const { commit } = await refreshSnapshot(deps, project);
    /**
     * A write whose approval was changed in the database.
     *
     * @param {string} id - The job's branch suffix
     * @param {string | null} answered - The stored record
     * @returns {Promise<SourceWrite | undefined>} The write once settled
     */
    const settled = async (id, answered) => {
      const write = await proposeJob(project, commit, { id, text: `${id}\n` });
      await t.store.run(
        "UPDATE approvals SET state = 'approved', answered = ? WHERE id = ?",
        [answered, String(write.approvalId)]
      );
      const [done] = await settleWrites(deps);

      return done;
    };

    const refused = await settled('j1', '{"how":"mcp"}');
    const kept = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    const applied = await settled('j2', null);

    assert.equal(refused?.state, 'denied');
    assert.match(String(refused?.error), /way that counts/);
    assert.equal(kept, 'v1\n');
    assert.equal(applied?.state, 'applied');
  });

  it('raises an alert when the host key no longer matches the pin', async () => {
    await t.services.fileRemotes.pin('web', {
      key: {
        type: 'ssh-ed25519',
        key: 'AAAAC3NzaC1lZDI1NTE5AAAAIG90aGVy',
        fingerprint: 'SHA256:old',
      },
      by: 'me',
    });
    const project = await createSiteProject();
    await assert.rejects(refreshSnapshot(deps, project), {
      code: 'E_CONFLICT',
    });
    const alerts = t.eventsOf('alert');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.data.kind, 'integration.host_key_changed');
  });

  it('applies two approved writes of one project one after the other', async () => {
    await pin();
    const project = await createSiteProject();
    const snapshot = await refreshSnapshot(deps, project);
    const first = await proposeJob(project, snapshot.commit, {
      id: 'a',
      text: 'from a\n',
    });
    const second = await proposeJob(project, snapshot.commit, {
      id: 'b',
      text: 'from b\n',
    });
    await approve(first);
    await approve(second);

    // Two sweeps side by side, as two approval events start them.
    const sweeps = await Promise.all([settleWrites(deps), settleWrites(deps)]);
    const states = sweeps
      .flat()
      .map(write => write.state)
      .toSorted();
    assert.deepEqual(states, ['applied', 'conflict']);
    const [won] = sweeps.flat().filter(write => write.state === 'applied');
    const now = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(now, won?.id === first.id ? 'from a\n' : 'from b\n');

    const alerts = t.eventsOf('alert');
    assert.equal(alerts.length, 1, 'the conflict is not silent');
    assert.equal(alerts[0]?.data.kind, 'source.write_conflict');
    assert.match(String(alerts[0]?.data.text), /index\.html/);
  });

  it('applies writes of one project one at a time across nodes too', async () => {
    await pin();
    const project = await createSiteProject();
    const snapshot = await refreshSnapshot(deps, project);
    // Another member of the cluster: a process of its own, so a lock of its
    // own; only the store is shared.
    const other = /** @type {typeof WriteBackModule} */ (
      await import(new URL('../write-back.mjs?node=b', import.meta.url).href)
    );
    const otherDeps = { ...deps, nodeId: 'node-b' };
    const first = await proposeJob(project, snapshot.commit, {
      id: 'a',
      text: 'from a\n',
    });
    const second = await proposeJob(
      project,
      snapshot.commit,
      { id: 'b', text: 'from b\n' },
      { deps: otherDeps, propose: proposeWrite }
    );
    assert.equal(second.nodeId, 'node-b');
    await approve(first);
    await approve(second);

    const together = await Promise.all([
      settleWrites(deps),
      other.settleWrites(otherDeps),
    ]);
    // The node that found the lease taken tries again on its next sweep.
    const after = await Promise.all([
      settleWrites(deps),
      other.settleWrites(otherDeps),
    ]);
    const settled = [...together.flat(), ...after.flat()];
    assert.deepEqual(settled.map(write => write.state).toSorted(), [
      'applied',
      'conflict',
    ]);
    const won = settled.find(write => write.state === 'applied');
    const now = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(now, won?.id === first.id ? 'from a\n' : 'from b\n');
    const lease = await t.services.leases.get(`source-write:${project.id}`);
    assert.equal(lease?.expiresAt, 0, 'the lease is given back');
  });

  it('closes the pending writes of a removed project', async () => {
    await pin();
    const project = await createSiteProject();
    const snapshot = await refreshSnapshot(deps, project);
    const write = await proposeJob(project, snapshot.commit, {
      id: 'gone',
      text: 'gone\n',
    });

    await t.services.queue.cancel(write.jobId, { by: 'test' });
    await t.services.projects.remove(project.id);

    const closed = await t.services.sourceWrites.get(write.id);
    assert.equal(closed.state, 'denied');
    assert.match(String(closed.error), /project was removed/);
    const approval = await t.services.approvals.get(String(write.approvalId));
    assert.equal(approval.state, 'cancelled');
    const settled = await settleWrites(deps);
    assert.deepEqual(settled, []);
    const kept = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(kept, 'v1\n');

    const again = await t.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
      sync: { maxAgeMin: 60 },
    });
    await writeFile(join(server.dir, 'www', 'index.html'), 'v2\n');
    const fresh = await refreshSnapshot(deps, again);
    assert.equal(fresh.changed, true, 'a new project never reuses a snapshot');
  });

  it('refuses a default branch on a file project', async () => {
    await assert.rejects(
      t.services.projects.create({
        name: 'site',
        sourceKind: 'sftp',
        remote: 'web',
        source: 'www',
        defaultBranch: 'main',
      }),
      /no default branch/
    );
    await createSiteProject();
    await assert.rejects(
      t.services.projects.update('site', { defaultBranch: 'main' }),
      /no default branch/
    );
  });
});
