import { serialWarning } from '#config/sections/merge-queue.mjs';
import { scrubText } from '#core/scrub.mjs';
import { DEFAULT_GIT_EMAIL } from '#executor/constants.mjs';
import { PROJECT_TOKENS } from '#services/git-project.mjs';

import { CLI_SESSION_HINT, cliHealth } from './cli-tokens.mjs';
import { EXPIRY_WARNING_MS } from './constants.mjs';
import { signInExpiry } from './credentials.mjs';
import { keySource } from './key-check.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CheckStatus,
 *   GitAccountRecord,
 *   GitProfileRecord,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} DoctorCheck
 * @property {string} id - A stable id
 * @property {string} label - What is checked
 * @property {CheckStatus | 'skip'} status - The verdict
 * @property {string} detail - Why
 */

/**
 * A day as `YYYY-MM-DD`.
 *
 * @param {number} at - The time in ms
 * @returns {string} The date
 */
const day = at => new Date(at).toISOString().slice(0, 10);

/**
 * A profile's check: info when its key cannot be checked as it is set up
 * (whatever an older check found), else its last check, or that it still
 * needs one.
 *
 * @param {Pick<Services, 'git'>} services - The accounts
 * @param {GitProfileRecord} profile - The profile
 * @returns {Promise<DoctorCheck>} The check
 */
const profileCheck = async (services, profile) => {
  const id = `git-profile-${profile.name}`;
  const label = `git profile ${profile.name}`;
  if (profile.signing !== 'none') {
    const source = await keySource(services, profile);
    if (typeof source === 'string') {
      return { id, label, status: 'info', detail: source };
    }
  }

  if (profile.lastCheck) {
    const { status, detail } = profile.lastCheck;

    return { id, label, status, detail: scrubText(detail, 500) };
  }

  return profile.signing === 'none'
    ? { id, label, status: 'ok', detail: `as ${profile.userEmail}, unsigned` }
    : {
        id,
        label,
        status: 'warn',
        detail: `not checked yet (vespiary git profiles check ${profile.name})`,
      };
};

/** @typedef {{ id: string, label: string, test: string }} CheckName */

/**
 * @param {GitAccountRecord} account - A shared account
 * @returns {CheckName} What its check is called, and the command that tests it
 */
const sharedName = ({ label }) => ({
  id: `git-account-${label}`,
  label: `git account ${label}`,
  test: `vespiary git accounts test ${label}`,
});

/**
 * @param {GitAccountRecord} account - A token entered on one project
 * @param {string} project - The project's name
 * @returns {CheckName} What its check is called, and the command that tests it
 */
const projectName = ({ label, projectId }, project) => {
  const flag =
    label === PROJECT_TOKENS['github-projects'].label
      ? ' --github-projects'
      : '';

  return {
    id: `git-account-${projectId}-${label}`,
    label: `git account ${label} of ${project}`,
    test: `vespiary git map token ${project} --test${flag}`,
  };
};

/**
 * An account's check: expiry, then its last test.
 *
 * @param {GitAccountRecord} account - The account
 * @param {number} now - The time
 * @param {CheckName} [named] - What the check is called
 * @returns {DoctorCheck} The check
 */
const accountCheck = (account, now, named = sharedName(account)) => {
  const { id, label, test } = named;
  const { lastCheck } = account;
  const expiresAt = signInExpiry(account, now);
  if (expiresAt !== null && expiresAt <= now) {
    return { id, label, status: 'fail', detail: 'the token has expired' };
  }

  if (expiresAt !== null && expiresAt - now < EXPIRY_WARNING_MS) {
    return {
      id,
      label,
      status: 'warn',
      detail: `the token expires ${day(expiresAt)}`,
    };
  }

  if (!lastCheck) {
    return {
      id,
      label,
      status: 'warn',
      detail: `not tested yet (${test})`,
    };
  }

  return {
    id,
    label,
    status: lastCheck.status,
    detail: scrubText(lastCheck.detail),
  };
};

/**
 * A shared account's check, with the state of its gh or glab sign-in.
 *
 * @param {Pick<Services, 'git' | 'secrets'>} services - The accounts
 * @param {GitAccountRecord} account - The account
 * @param {number} now - The time
 * @returns {Promise<DoctorCheck>} The check
 */
const sharedAccountCheck = async (services, account, now) => {
  const check = accountCheck(account, now);
  if (account.method !== 'cli') {
    return check;
  }
  const problem = await cliHealth(services, account, now);
  if (problem && check.status === 'fail') {
    check.detail += `, ${problem}`;
  } else if (problem) {
    check.status = 'warn';
    check.detail = problem;
  }
  if (!check.detail.includes(CLI_SESSION_HINT)) {
    check.detail += `. ${CLI_SESSION_HINT}`;
  }

  return check;
};

/**
 * The checks of the tokens entered on single projects.
 *
 * @param {Pick<Services, 'git' | 'projects'>} services - Accounts and projects
 * @param {number} now - The time
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const projectTokenChecks = async (services, now) => {
  const accounts = await services.git.listProjectAccounts();
  const projects = await services.projects.list();
  const names = new Map(projects.map(project => [project.id, project.name]));

  return accounts.map(account => {
    const id = String(account.projectId);

    return accountCheck(
      account,
      now,
      projectName(account, names.get(id) ?? id)
    );
  });
};

/**
 * The identity commits fall back to without a default profile: the node's
 * `executor.gitUser`, which no host verifies while it is the default email.
 *
 * @param {{ gitUser: { email: string | null } }} executor - The `executor`
 * settings
 * @returns {DoctorCheck} The check
 */
const fallbackCheck = executor => {
  const check = { id: 'git-identity', label: 'git identity' };

  return executor.gitUser.email
    ? {
        ...check,
        status: 'ok',
        detail: `no default profile: commits as executor.gitUser ${executor.gitUser.email}`,
      }
    : {
        ...check,
        status: 'warn',
        detail: `no default profile and no executor.gitUser.email: commits as ${DEFAULT_GIT_EMAIL}, which no host verifies (vespiary git profiles add --default)`,
      };
};

/**
 * What `vespiary doctor` reports about git, from the stored checks: no
 * request reaches a host.
 *
 * @param {Pick<Services, 'git' | 'settings' | 'secrets' | 'projects' | 'kv'>} services - Profiles, accounts
 * and the executor settings
 * @param {number} now - The time
 * @param {{ everyProject: boolean }} [scope] - Whether the reader may see
 * every project, and so whose tokens are their own
 * @returns {Promise<DoctorCheck[]>} The checks
 */
export const doctorChecks = async (
  services,
  now,
  { everyProject } = { everyProject: true }
) => {
  const accounts = await services.git.listAccounts();
  const profiles = await services.git.listProfiles();
  /** @type {DoctorCheck[]} */
  const checks = [];
  const reduced = await services.kv.get('doctor', 'serialQueue');
  if (reduced) {
    checks.push({
      id: 'merge-queue',
      label: 'Merge queue upgrade',
      status: 'warn',
      detail: serialWarning,
    });
  }
  if (!profiles.some(profile => profile.isDefault)) {
    const executor = await services.settings.get('executor');
    checks.push(fallbackCheck(executor));
  }

  for (const profile of profiles) {
    const check = await profileCheck(services, profile);
    checks.push(check);
  }

  for (const account of accounts) {
    const check = await sharedAccountCheck(services, account, now);
    checks.push(check);
  }

  if (everyProject) {
    const tokens = await projectTokenChecks(services, now);
    checks.push(...tokens);
  }

  const damaged = await services.projects.invalidSettings();
  for (const name of damaged) {
    checks.push({
      id: `git-settings-${name}`,
      label: `git project ${name}`,
      status: 'warn',
      detail: `Invalid stored project settings for ${name}. Repair provider_overrides.`,
    });
  }
  const affected = await services.projects.credentialProjects();
  for (const name of affected) {
    checks.push({
      id: `git-source-${name}`,
      label: `git project ${name}`,
      status: 'warn',
      detail:
        'Remove embedded credentials from the project URL and rotate the exposed credentials.',
    });
  }

  return checks;
};
