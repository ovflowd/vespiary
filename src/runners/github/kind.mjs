import { LIVE_SLOT_STATES } from '../constants.mjs';
import { KV_JOBS_PREFIX } from './constants.mjs';
import { withAccount } from './credential.mjs';
import {
  githubOptions,
  optionWarnings,
  parseCredential,
  refuseRegistrationMove,
} from './options.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RunnerKind, RunnerPool } from '../types.d.ts' */
/** @import { GithubOptions } from './types.d.ts' */

/**
 * What each GitHub pool problem says, cleared on recovery; `{pool}`
 * is the pool's name. The text names the pool only: GitHub's messages stay
 * on the dashboard.
 *
 * @type {Record<string, string>}
 */
const GITHUB_PROBLEMS = {
  register:
    'GitHub runner pool {pool} cannot register runners; see vespiary runners show {pool}.',
  offline:
    'A runner of GitHub pool {pool} has been offline on GitHub while idle for over two minutes.',
  version:
    'The runner version of GitHub pool {pool} stops getting jobs within 14 days.',
  cleanup:
    'GitHub pool {pool} has a slot out of service after cleanup. Cleanup retries automatically for enabled slots. Check vespiary runners show {pool} and the slot unit log.',
  disk: 'Free disk on the node of GitHub pool {pool} is below its floor; no new runners start.',
  visibility:
    'GitHub pool {pool} is blocked: its scope admits repositories it may not serve (public or internal); idle runners were removed.',
};

/**
 * GitHub Actions self-hosted runners. A standalone kind: no vendor
 * orchestrator, the daemon is the orchestrator. It mints a just-in-time
 * registration for each free slot, hands it to root for the slot user and
 * starts the slot's unit; the runner takes one job and exits, root cleans
 * the slot, and the daemon starts a fresh one.
 *
 * @type {RunnerKind}
 */
export const githubKind = {
  id: 'github',
  provider: null,
  experimental: true,
  // The daemon hands each slot one job, as a vendor orchestrator would.
  shape: 'orchestrated',
  manifest: 'shared',
  // The primary mints each registration and hands it over the tunnel.
  satellites: true,
  serves: 'queued workflow jobs wait for another runner',
  // The cleanup warning has its own reminder.
  repeatAlerts: false,
  // The oldest runner GitHub still registers (changelog of 2026-06-12).
  minVersion: '2.329.0',
  title: 'GitHub Actions (self-hosted runners)',
  options: githubOptions,
  mcp: false,
  unit: 'runner',
  work: 'workflow job',
  liveStates: LIVE_SLOT_STATES,
  // A drain lets jobs finish; only a stop cancels them.
  endingActions: ['stop'],
  restartLabel: 'Clear faults',
  // Each runner is registered afresh for every job, with the options then.
  restartForOptions: false,
  // There is no orchestrator log: each slot has its own.
  slotLogsOnly: true,
  // Read for each registration.
  secret: { label: 'GitHub App or token', readAtStart: false },
  removal:
    'Its runners are removed from GitHub as they finish and its slots stop taking jobs.',
  shrinkResets: null,
  problems: {
    alert: 'runner.github',
    noun: 'GitHub pool',
    texts: GITHUB_PROBLEMS,
  },
  ending: 'cancels {n} running workflow job(s); GitHub marks them cancelled',
  /**
   * Checks a credential before it is stored: a GitHub App or a token.
   *
   * @param {string} secret - The credential
   * @returns {void}
   */
  checkSecret(secret) {
    parseCredential(secret);
  },
  checkChange: refuseRegistrationMove,
  /**
   * What the options loosen: public or internal repositories, persistent
   * runners, classic tokens.
   *
   * @param {Record<string, unknown>} options - The parsed options
   * @returns {string[]} The warnings
   */
  warnings(options) {
    return optionWarnings(/** @type {GithubOptions} */ (options));
  },
  resolveInput: withAccount,
  /**
   * The last jobs the pool ran, kept by its node.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {RunnerPool} pool - The pool
   * @returns {Promise<Record<string, unknown>>} The jobs, newest first
   */
  async details(ctx, pool) {
    const jobs = await ctx.services.kv.get(
      'runners',
      `${KV_JOBS_PREFIX}${pool.id}`
    );

    return { jobs: Array.isArray(jobs) ? jobs : [] };
  },
};
