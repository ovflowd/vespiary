import { constants } from 'node:fs/promises';
import { join } from 'node:path';

import { isAccessible, readTextFile } from '#core/fs.mjs';

import { GITHUB_WEB } from '../constants.mjs';
import { CREDENTIAL_MARK } from '../credential-shell.mjs';
import { markedCheck } from '../doctor-status.mjs';
import { runnerLayout } from '../manifest.mjs';
import { RESET_MARK } from '../slot-shell.mjs';
import { createGithubClient } from './client.mjs';
import { CI_UNIT, VERSION_WARN_MS } from './constants.mjs';
import { poolCredential } from './credential.mjs';
import { githubOptions, parseScope } from './options.mjs';
import { checkScope, listRunners } from './registrar.mjs';
import { cachedVersion } from './release.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { DoctorCheck, RunnerManifest, RunnerPool } from '../types.d.ts' */
/**
 * @import {
 *   GithubCredential,
 *   GithubDeps,
 *   GithubHostDeps,
 *   GithubOptions,
 *   GithubPoolStatus,
 * } from './types.d.ts'
 */

/** How long an outbound check waits. */
const REACH_TIMEOUT_MS = 5000;

/**
 * A check.
 *
 * @param {string} name - What was checked
 * @param {boolean} ok - Whether it passed
 * @param {string} detail - What was found
 * @returns {DoctorCheck} The check
 */
const check = (name, ok, detail) => ({ name, ok, detail });

/**
 * A failed check that found something outdated or unsafe, not missing.
 *
 * @param {string} name - What was checked
 * @param {string} detail - What was found
 * @returns {DoctorCheck} The check
 */
const staleCheck = (name, detail) => ({
  ...check(name, false, detail),
  stale: true,
});

/**
 * Whether a URL answers at all: any HTTP status means the network path is
 * open.
 *
 * @param {GithubDeps} deps - fetch
 * @param {string} url - The URL
 * @returns {Promise<string | null>} Null when it answered, else why not
 */
const reach = async (deps, url) => {
  try {
    await deps.fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(REACH_TIMEOUT_MS),
    });

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/**
 * Rootless Docker for the slots, and whether rootful Docker is installed
 * too: container jobs bind `/var/run/docker.sock` whatever `DOCKER_HOST`
 * says.
 *
 * @returns {Promise<DoctorCheck>} The check
 */
const dockerCheck = async () => {
  const rootless = await isAccessible(
    '/usr/bin/dockerd-rootless.sh',
    constants.X_OK
  );
  const rootful = await isAccessible('/var/run/docker.sock');

  if (!rootless) {
    return check(
      'github docker',
      false,
      'install docker-ce-rootless-extras and uidmap for container jobs'
    );
  }

  if (rootful) {
    return staleCheck(
      'github docker',
      'rootful Docker is installed too: container jobs and Docker actions bind /var/run/docker.sock, so check that slot users cannot open it (untested)'
    );
  }

  return check('github docker', true, 'rootless Docker per slot');
};

/** The command that installs the current units and scripts. */
const AGAIN = 'vespiary install runners --kind github';

/**
 * Whether root's scripts for the GitHub slots are the current ones.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const rootScriptChecks = async manifest => {
  const { ciBin } = runnerLayout(manifest);
  const credential = await readTextFile(join(ciBin, 'slot-credential'));
  const cleanup = await readTextFile(join(ciBin, 'slot-cleanup'));

  return [
    markedCheck('github slot-credential', credential, {
      mark: CREDENTIAL_MARK,
      old: 'written by an earlier version',
      again: AGAIN,
    }),
    markedCheck('github slot-cleanup', cleanup, {
      mark: RESET_MARK,
      old: 'written by an earlier version',
      again: AGAIN,
    }),
  ];
};

/**
 * The install's GitHub part: the unit, the scripts and rootless Docker.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {{ systemdDir: string }} options - Where the units are
 * @returns {Promise<DoctorCheck[]>} The checks
 */
export const githubInstallChecks = async (manifest, options) => {
  const github = manifest.github;

  if (!github) {
    return [
      check(
        'github install',
        false,
        'no GitHub slots: run vespiary install runners --kind github --max-slots <n> as root'
      ),
    ];
  }

  const layout = runnerLayout(manifest);
  const unit = await isAccessible(
    join(options.systemdDir, `${CI_UNIT}@.service`)
  );
  const cleanup = await isAccessible(
    join(layout.ciBin, 'slot-cleanup'),
    constants.X_OK
  );
  const scripts = await rootScriptChecks(manifest);
  const unitText = await readTextFile(
    join(options.systemdDir, `${CI_UNIT}@.service`)
  );
  const checks = [
    check(
      'github install',
      unit && cleanup,
      unit && cleanup
        ? `${github.slots.length} slot(s), ${github.arch}, Docker ${github.docker}`
        : `${CI_UNIT}@.service or the cleanup script is missing: run vespiary install runners --kind github again`
    ),
    ...scripts,
  ];

  if (unitText !== null && !unitText.includes('.register')) {
    checks.push(
      staleCheck(
        'github registration token',
        "a persistent runner's job can read its registration token: run sudo vespiary install runners --kind github again"
      )
    );
  }

  if (
    unitText !== null &&
    /^Environment=ACTIONS_RUNNER_HOOK_JOB_\w+=.*\/job-(?:started|completed)$/m.test(
      unitText
    )
  ) {
    checks.push(
      staleCheck(
        'github job hooks',
        'the runner refuses hook scripts without an extension, and with them every job: run sudo vespiary install runners --kind github again with the same --max-slots, --docker, --memory and --cpu'
      )
    );
  }

  if (github.docker === 'rootless') {
    const docker = await dockerCheck();

    checks.push(docker);
  }

  return checks;
};

/**
 * Outbound HTTPS to the API and github.com.
 *
 * @param {string} name - The pool's check prefix
 * @param {GithubDeps} github - fetch and the URLs
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const reachChecks = async (name, github) => {
  const web = github.webUrl ?? GITHUB_WEB;
  /** @type {DoctorCheck[]} */
  const checks = [];

  for (const url of [`${github.apiUrl}/`, `${web}/`]) {
    const failure = await reach(github, url);

    checks.push(
      check(
        `${name} reaches ${new URL(url).host}`,
        failure === null,
        failure ?? 'outbound HTTPS works'
      )
    );
  }

  return checks;
};

/**
 * Free disk against the pool's floor.
 *
 * @param {string} name - The pool's check prefix
 * @param {{ root: string, floorGb: number, host: GithubHostDeps }} target
 * - The runners root, the floor and the host
 * @returns {Promise<DoctorCheck>} The check
 */
const diskCheck = async (name, { root, floorGb, host }) => {
  const free = await host.diskFree(root);

  if (free === null) {
    return check(`${name} disk`, false, `cannot read free space on ${root}`);
  }

  return check(
    `${name} disk`,
    free >= floorGb * 1024 ** 3,
    `${Math.floor(free / 1024 ** 3)} GiB free, floor ${floorGb} GiB`
  );
};

/**
 * The cached runner and how long GitHub keeps giving it jobs.
 *
 * @param {string} name - The pool's check prefix
 * @param {{ root: string, pool: RunnerPool }} target - The runners root and
 * the pool, whose status has the end-of-life date
 * @returns {Promise<DoctorCheck>} The check
 */
const versionCheck = async (name, { root, pool }) => {
  const version = await cachedVersion(root);
  const status = /** @type {GithubPoolStatus} */ (pool.status);
  const deprecatesAt = Number(status.runner?.deprecatesAt ?? Number.NaN);

  if (version === null) {
    return check(
      `${name} runner version`,
      false,
      'no verified runner cached yet: start the pool and the daemon downloads one'
    );
  }

  if (
    Number.isFinite(deprecatesAt) &&
    deprecatesAt - Date.now() < VERSION_WARN_MS
  ) {
    const day = new Date(deprecatesAt).toISOString().slice(0, 10);

    return check(
      `${name} runner version`,
      false,
      `${version} stops getting jobs on ${day}`
    );
  }

  return check(`${name} runner version`, true, `${version}, SHA-256 checked`);
};

/**
 * The credential, its permissions and the scope's visibility, as GitHub
 * answers them. A failure names the missing permission.
 *
 * @param {string} name - The pool's check prefix
 * @param {{ credential: GithubCredential, source: string,
 * options: GithubOptions, github: GithubDeps }} target - The credential,
 * where it comes from, the options and GitHub
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const accessChecks = async (name, { credential, source, options, github }) => {
  const scope = parseScope(options.scope);

  try {
    const client = createGithubClient(github, credential, scope);
    const result = await checkScope(client, scope, options);

    await listRunners(client, scope, { prefix: 'vsp-' });

    const visible =
      scope.kind === 'org'
        ? `runner group ${options.group} admits no public repositories`
        : 'private repository';

    return [
      check(
        `${name} permissions`,
        true,
        `${credential.type === 'app' ? 'GitHub App' : 'token'} (${source === 'pool' ? "the pool's own" : source}) reads ${options.scope} and its runners (write is checked at the first registration)`
      ),
      check(`${name} visibility`, result.allowed, result.reason ?? visible),
      ...result.warnings.map(warning =>
        check(`${name} fork pull requests`, false, warning)
      ),
    ];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return [check(`${name} permissions`, false, message)];
  }
};

/**
 * A GitHub pool's credential, its permissions and its scope's visibility:
 * the checks that need GitHub, not this node's install. The Integrations page
 * runs them as the pool's test from any node with the store.
 *
 * @param {Pick<Services, 'git' | 'runners' | 'secrets'>} services - Git
 * accounts, pools and secrets
 * @param {{ pool: RunnerPool, github: GithubDeps }} target - The pool and
 * GitHub
 * @returns {Promise<DoctorCheck[]>} The checks
 */
export const githubCredentialChecks = async (services, { pool, github }) => {
  const name = `pool ${pool.name}`;
  const options = /** @type {GithubOptions} */ (
    githubOptions.parse(pool.options)
  );
  /** @type {Awaited<ReturnType<typeof poolCredential>>} */
  let found;

  try {
    found = await poolCredential(services, pool, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return [check(`${name} credential`, false, message)];
  }

  if (!found.credential) {
    return [
      check(
        `${name} credential`,
        false,
        `none set: vespiary runners set ${pool.name} --account <git account>, --app-id <id> --app-key @key.pem, or --github-token -`
      ),
    ];
  }

  return accessChecks(name, {
    credential: found.credential,
    source: found.source,
    options,
    github,
  });
};

/**
 * The checks of one GitHub pool: outbound access, free disk, the cached
 * runner, its credential and permissions, and its scope's visibility.
 *
 * @param {Services} services - The service layer
 * @param {{ manifest: RunnerManifest, pool: RunnerPool, github: GithubDeps,
 * host: GithubHostDeps }} target - The install, the pool, GitHub and the
 * host
 * @returns {Promise<DoctorCheck[]>} The checks
 */
export const githubPoolChecks = async (services, target) => {
  const { manifest, pool, github, host } = target;
  const name = `pool ${pool.name}`;
  const options = /** @type {GithubOptions} */ (
    githubOptions.parse(pool.options)
  );
  const root = runnerLayout(manifest).root;
  const reached = await reachChecks(name, github);
  const disk = await diskCheck(name, {
    root,
    floorGb: options.diskFloorGb,
    host,
  });
  const version = await versionCheck(name, { root, pool });
  const granted = await githubCredentialChecks(services, { pool, github });

  return [...reached, disk, version, ...granted];
};
