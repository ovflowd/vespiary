import { api } from '../../lib/api.mjs';

/**
 * What setup has made so far, judged from what exists, by step: the same
 * checks drive the wizard's progress and the Overview's checklist.
 *
 * @typedef {object} SetupChecks
 * @property {boolean} accounts - A provider account exists
 * @property {boolean} project - A project is registered
 * @property {boolean} messaging - A chat channel is configured
 * @property {boolean} people - Someone has a linked chat account
 */

/**
 * Whether anyone has a chat account linked.
 *
 * @param {any[]} people - People as GET /people lists them
 * @returns {boolean} True when one has at least one identity
 */
export const anyoneLinked = people =>
  people.some(person =>
    Object.values(person.identities ?? {}).some(
      ids => /** @type {string[]} */ (ids).length > 0
    )
  );

/**
 * Loads the checks every signed-in admin can read.
 *
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<SetupChecks>} Which steps are done
 */
export const loadSetupChecks = async signal => {
  const [accounts, projects, people, messaging] = await Promise.all([
    api.get('/accounts', { signal }),
    api.get('/projects', { signal }),
    api.get('/people', { signal }),
    api.get('/settings/messaging', { signal }),
  ]);

  return {
    accounts: accounts.accounts.length > 0,
    project: projects.projects.length > 0,
    messaging: messaging.value.channels.length > 0,
    people: anyoneLinked(people.people),
  };
};

/**
 * The wizard's checks: setup's own, the passkey, which signing in proves, and
 * the agents, done once their settings were saved.
 *
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<Record<string, boolean>>} Which steps are done, by id
 */
export const loadWizardChecks = async signal => {
  const [checks, orchestrator, swarm] = await Promise.all([
    loadSetupChecks(signal),
    api.get('/settings/orchestrator', { signal }),
    api.get('/settings/swarm', { signal }),
  ]);

  return {
    ...checks,
    passkey: true,
    providers: orchestrator.version > 0 || swarm.version > 0,
  };
};
