/** A satellite with a saved commit, and a primary that has no clone of it. */
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { createNodeOps } from '#cluster/node-ops.mjs';
import { createTunnelHub } from '#cluster/tunnel/hub.mjs';
import { OP_PARAMS, OP_RESULTS } from '#cluster/tunnel/protocol.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  cleanupExecutors,
} from '#test/executor.mjs';

import { gitEnvironmentFrom } from '../../git.mjs';
import { repositoryIdentity } from '../../publish.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/** @typedef {{corrupt:boolean,once:boolean,endless:boolean,sent:number,calls:number,late:number}} Tunnel - Damage or delay what the node sends, and count it */
/** @typedef {{id:string,leaseToken:string}} Leased - Job this node took */
/** @typedef {{commit:string,options:{cwd:string,env:Record<string,string>}}} Saved - Unpushed work */
/** @typedef {object} Satellite
 * @property {Awaited<ReturnType<typeof createExecutorHarness>>} h - The node
 * @property {string} source - The Git host's repository
 * @property {Project} project - Its project
 * @property {string} cwd - The node's clone
 * @property {ModuleContext} primary - A primary without the clone
 * @property {Tunnel} tunnel - What the node sends, and how
 * @property {(branch:string,parentId?:string)=>Promise<Leased>} start - Takes a job
 * @property {(job:Leased)=>Promise<Saved>} finish - Saves the clone's HEAD
 */

/** A job on this node, which plays a satellite of a primary without the clone.
 * @param {TestContext} t - Test
 * @param {string[]} [filter] - How the satellite cloned
 * @returns {Promise<Satellite>} The repositories and the primary's tunnel
 */
export async function satellite(t, filter = []) {
  const h = await createExecutorHarness();
  cleanupExecutors(t, h, h.executor());
  const source = await createSourceRepo();
  h.track(source);
  git(source, ['config', 'uploadpack.allowFilter', 'true']);
  git(source, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const project = await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: pathToFileURL(source).href,
    defaultBranch: 'main',
  });
  const cwd = h.ctx.paths.repo(project.name);

  /** @param {string} branch - Branch the job reports
   * @param {string} [parentId] - Work it continues
   * @returns {Promise<Leased>} The leased job
   */
  const start = async (branch, parentId) => {
    const { queue } = h.services;
    const job = await queue.enqueue(
      { project: project.id, title: 'Edit', prompt: 'Go', parentId },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: h.ctx.nodeId });
    assert.ok(lease);
    await queue.markRunning(job.id, lease.leaseToken, {
      branch: branch || `vespiary/${job.id}`,
    });
    return lease;
  };
  /** @param {Awaited<ReturnType<typeof start>>} job - Finished job
   * @returns {Promise<Saved>} The saved commit and the clone
   */
  const finish = async job => {
    const options = { cwd, env: gitEnvironmentFrom(process.env) };
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const identity = await repositoryIdentity(project, options);
    await h.services.queue.complete(job.id, job.leaseToken, {
      resultText: 'done',
      metadata: {
        commit,
        commits: 1,
        pushed: false,
        repositoryIdentity: identity,
      },
    });
    return { commit, options };
  };
  git(source, ['clone', ...filter, project.source, cwd]);

  const primary = {
    ...h.ctx,
    nodeId: 'primary',
    paths: { ...h.ctx.paths, repo: () => `${source}-absent` },
  };
  const hub = createTunnelHub(primary, /** @type {any} */ ({}));
  t.after(() => hub.close());
  const ops = /** @type {any} */ (createNodeOps(h.ctx));
  t.mock.method(hub, 'connected', () => true);
  const tunnel = {
    corrupt: false,
    once: false,
    endless: false,
    sent: 0,
    calls: 0,
    late: 0,
  };
  /** @type {typeof hub.call} */
  const call = async (node, op, params) => {
    assert.equal(node, h.ctx.nodeId);
    assert.equal(op, 'git.saved');
    // The satellite has no login: it cannot reach the Git host.
    await rename(source, `${source}-away`);
    try {
      const response = await ops[op](OP_PARAMS[op].parse(params));
      if ((tunnel.corrupt || tunnel.once) && response.data) {
        response.data = `AAAA${response.data.slice(4)}`;
        tunnel.once = false;
      }
      const { offset } = /** @type {{offset:number}} */ (params);
      if (offset >= 0) {
        tunnel.calls += 1;
        tunnel.sent += Buffer.from(response.data, 'base64').length;
      }
      if (tunnel.endless && offset >= 0) {
        // Full chunks without end, each ten minutes after the last.
        assert.ok(tunnel.calls < 20, 'the transfer goes on');
        tunnel.late += 10 * 60_000;
        response.data = Buffer.alloc(1024 * 1024).toString('base64');
      }
      return OP_RESULTS[op].parse(response);
    } finally {
      await rename(`${source}-away`, source);
    }
  };
  t.mock.method(hub, 'call', call);
  return { h, source, project, cwd, primary, tunnel, start, finish };
}
