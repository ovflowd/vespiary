import { githubOptions, parseCredential } from './options.mjs';

/** @import { RunnerKind } from '../types.d.ts' */

/**
 * GitHub Actions self-hosted runners. A standalone kind: no vendor
 * orchestrator, the daemon is the orchestrator. It mints a just-in-time
 * registration for each free slot, hands it over as a systemd credential
 * and starts the slot's unit; the runner takes one job and exits, root
 * cleans the slot, and the daemon starts a fresh one.
 *
 * @type {RunnerKind}
 */
export const github = {
  id: 'github',
  provider: null,
  experimental: true,
  // The daemon hands each slot one job, as a vendor orchestrator would.
  shape: 'orchestrated',
  serves: 'queued workflow jobs wait for another runner',
  // Alerts go out once and again on recovery, never on a timer.
  repeatAlerts: false,
  // The oldest runner GitHub still registers (changelog of 2026-06-12).
  minVersion: '2.329.0',
  title: 'GitHub Actions (self-hosted runners)',
  options: githubOptions,
  mcp: false,
  /**
   * Checks a credential before it is stored: a GitHub App or a token.
   *
   * @param {string} secret - The credential
   * @returns {void}
   */
  checkSecret(secret) {
    parseCredential(secret);
  },
};
