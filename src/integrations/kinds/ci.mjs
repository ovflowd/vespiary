import { githubCredentialChecks } from '#runners/github/doctor.mjs';
import { removePoolAndTokens } from '#runners/remove.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  stampOf,
  testedStatus,
} from '../shared.mjs';

/** @import { TestDeps } from '../types.d.ts' */
/** @import { RunnerPool } from '#runners/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   IntegrationAdapter,
 *   IntegrationStatus,
 *   LastTest,
 *   ListContext,
 * } from '../types.d.ts'
 */

/** Pool states the reconciler reports when the pool does not work. */
const FAILING_STATES = new Set(['failed', 'down', 'degraded']);

/**
 * Whether a pool works: a stopped pool is off on purpose; the reconciler's
 * state beats an older test, and a failed test beats slots not installed on
 * its node yet, a step left to do.
 *
 * @param {RunnerPool} pool - The pool
 * @param {LastTest | undefined} last - Its last test
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
const poolStatus = (pool, last) => {
  if (pool.desired === 'stopped') {
    return { status: 'disabled', detail: null };
  }

  if (FAILING_STATES.has(pool.status.state)) {
    return { status: 'failing', detail: null };
  }

  const tested = testedStatus(last);

  if (tested?.status === 'failing') {
    return tested;
  }

  if (pool.status.state === 'not-installed') {
    return {
      status: 'needs_setup',
      detail:
        'install its slots as root with `vespiary install runners --kind github`',
    };
  }

  return {
    status:
      pool.status.state === 'running' ? 'ok' : (tested?.status ?? 'untested'),
    detail: null,
  };
};

/**
 * Lists the GitHub Actions runner pools. Nothing else depends on a pool; it
 * depends on its git account, which lists the pool as its user.
 *
 * @param {Services} services - Runner pools and the names of their nodes
 * @param {ListContext} context - The last tests
 * @returns {ReturnType<IntegrationAdapter['list']>} The integrations
 */
const list = async (services, { tests }) => {
  const pools = await services.runners.listPools();
  const nodes = await services.nodes.list();
  const names = new Map(nodes.map(({ id, name }) => [id, name]));

  return pools
    .filter(pool => pool.kind === 'github')
    .map(pool => {
      // Its options, credential and desired state all move updatedAt.
      const stamp = stampOf([pool.updatedAt]);
      const last = currentTest(tests, `ci:${pool.id}`, stamp);
      const { status, detail } = poolStatus(pool, last);
      const node = names.get(pool.nodeId);
      const scope =
        typeof pool.options.scope === 'string' ? pool.options.scope : null;

      return integration({
        group: 'ci',
        ref: pool.id,
        nodeId: pool.nodeId,
        kind: 'github-actions',
        name: pool.name,
        status,
        detail: joinDetail([
          scope,
          `${pool.instances} ${pool.instances === 1 ? 'runner' : 'runners'}${node ? ` on ${node}` : ''}`,
          pool.status.state,
          detail,
        ]),
        checkedAt: last?.at ?? null,
        stamp,
      });
    });
};

/** @type {IntegrationAdapter} */
export const ciIntegrations = {
  group: 'ci',
  removeAction: 'runner.pool.rm',
  list,

  /**
   * Checks the pool's credential, its permissions and its scope with
   * GitHub: the part of `runners doctor` that does not need the node.
   *
   * @param {TestDeps} deps - Services and GitHub
   * @param {string} ref - The pool id
   * @returns {ReturnType<IntegrationAdapter['test']>} The outcome
   */
  async test(deps, ref) {
    const pool = await deps.services.runners.getPool(ref);
    const checks = await githubCredentialChecks(deps.services, {
      pool,
      github: deps.github,
    });
    const failed = checks.filter(check => !check.ok);
    const shown = failed.length > 0 ? failed : checks;

    return {
      ok: failed.length === 0,
      detail: shown.map(check => check.detail).join('; '),
    };
  },

  /**
   * Nothing depends on a pool.
   *
   * @returns {Promise<void>}
   */
  async detach() {},

  /**
   * Removes a stopped pool with its own credential, and revokes its slots'
   * tokens; the service refuses while it runs.
   *
   * @param {Services} services - Runner pools and tokens
   * @param {string} ref - The pool id
   * @returns {Promise<void>}
   */
  async remove(services, ref) {
    await removePoolAndTokens(services, ref, { deleteSecret: true });
  },
};
