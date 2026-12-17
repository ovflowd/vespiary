import { z } from 'zod';

import { conflict, hasErrorCode, invalid } from '#core/errors.mjs';

/**
 * @import {
 *   GithubClient,
 *   GithubOptions,
 *   GithubRunner,
 *   GithubScope,
 *   JitConfig,
 * } from './types.d.ts'
 */

/** The runner group repository runners belong to. */
const REPO_DEFAULT_GROUP = 1;

/** Pages of runners read at most, 100 each. */
/** At most 10,000 runners are read; a scope with more is reported truncated. */
const MAX_PAGES = 100;
const PER_PAGE = 100;

const runnerSchema = z.looseObject({
  id: z.number().int(),
  name: z.string(),
  status: z.string().default('offline'),
  busy: z.boolean().default(false),
  version: z.string().nullish(),
  labels: z
    .array(z.looseObject({ name: z.string() }))
    .default([])
    .transform(labels => labels.map(label => label.name)),
});

const jitSchema = z.looseObject({
  runner: runnerSchema,
  encoded_jit_config: z.string().min(1),
});

const groupsSchema = z.looseObject({
  runner_groups: z.array(
    z.looseObject({
      id: z.number().int(),
      name: z.string(),
      allows_public_repositories: z.boolean().default(false),
      visibility: z.string().optional(),
    })
  ),
});

const repoSchema = z.looseObject({
  private: z.boolean(),
  visibility: z.string().optional(),
});

/**
 * The permission a scope's runner endpoints need, as GitHub names it for
 * Apps and fine-grained tokens.
 *
 * @param {GithubScope} scope - The scope
 * @param {'read' | 'write'} level - Read or write
 * @returns {string} The permission
 */
export const runnerPermission = (scope, level) =>
  scope.kind === 'org'
    ? `"Self-hosted runners: ${level}" (organization)`
    : `"Administration: ${level}" (repository)`;

/**
 * Reads one GitHub answer through a zod schema.
 *
 * @template T
 * @param {z.ZodType<T>} schema - The schema
 * @param {unknown} body - The body
 * @param {string} what - What it is, for the error
 * @returns {T} The value
 */
const parse = (schema, body, what) => {
  const parsed = schema.safeParse(body);

  if (!parsed.success) {
    throw invalid(`GitHub answered ${what} in an unexpected shape`);
  }

  return parsed.data;
};

/**
 * Checks that a scope may use Vespiary's runners: a repository must be
 * private (internal only with `allowInternal`), an organization's runner
 * group must not admit public repositories, unless `allowPublic`. Run
 * before every mint (cached by the caller) and periodically.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {Pick<GithubOptions, 'group' | 'allowPublic' | 'allowInternal'>}
 * options - The pool's options
 * @returns {Promise<{ allowed: boolean, reason: string | null,
 * groupId: number, warnings: string[] }>} Whether it may mint, why not,
 * the runner group id and warnings
 */
export const checkScope = async (client, scope, options) => {
  /** @type {string[]} */
  const warnings = [];
  let groupId = REPO_DEFAULT_GROUP;
  let reason = null;

  if (scope.kind === 'repo') {
    const response = await client.request('GET', scope.base, {
      need: '"Metadata: read" (repository)',
    });
    const repo = parse(repoSchema, response.body, 'the repository');
    const visibility = repo.visibility ?? (repo.private ? 'private' : 'public');

    if (visibility === 'public' && !options.allowPublic) {
      reason = `${scope.owner}/${scope.repo} is public: anyone can run code on these runners through a pull request (allowPublic overrides)`;
    } else if (visibility === 'internal' && !options.allowInternal) {
      reason = `${scope.owner}/${scope.repo} is internal: every enterprise member can push to it (allowInternal overrides)`;
    }
  } else {
    const response = await client.request(
      'GET',
      `${scope.base}/actions/runner-groups?per_page=100`,
      { need: runnerPermission(scope, 'read') }
    );
    const groups = parse(groupsSchema, response.body, 'the runner groups');
    const group = groups.runner_groups.find(
      item => item.name.toLowerCase() === options.group.toLowerCase()
    );

    if (!group) {
      throw invalid(
        `runner group ${JSON.stringify(options.group)} not found in ${scope.owner}`
      );
    }

    groupId = group.id;

    if (group.allows_public_repositories && !options.allowPublic) {
      reason = `runner group ${group.name} of ${scope.owner} admits public repositories: turn that off in the organization's runner group settings (allowPublic overrides)`;
    }
  }

  const fork = await forkPullRequests(client, scope);

  if (fork) {
    warnings.push(
      `${scope.base.slice(1)} runs workflows from fork pull requests on private repositories: anyone with read access can run code on these runners`
    );
  }

  return { allowed: reason === null, reason, groupId, warnings };
};

/**
 * Whether the scope runs workflows from fork pull requests on private
 * repositories. Unknown (null) when the credential may not read it.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @returns {Promise<boolean | null>} The setting
 */
const forkPullRequests = async (client, scope) => {
  try {
    const response = await client.request(
      'GET',
      `${scope.base}/actions/permissions/fork-pr-workflows-private-repos`
    );

    return response.body?.run_workflows_from_fork_pull_requests === true;
  } catch (error) {
    if (hasErrorCode(error, 'E_RATE_LIMITED')) {
      throw error;
    }

    return null;
  }
};

/**
 * Mints a just-in-time runner: one registration that takes one job.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {{ name: string, groupId: number, labels: string[],
 * workFolder: string }} runner - Its name, group, labels and work folder
 * @returns {Promise<JitConfig>} The runner and its encoded config
 */
export const mintJit = async (client, scope, runner) => {
  const response = await client.request(
    'POST',
    `${scope.base}/actions/runners/generate-jitconfig`,
    {
      body: {
        name: runner.name,
        runner_group_id: runner.groupId,
        labels: runner.labels,
        work_folder: runner.workFolder,
      },
      need: runnerPermission(scope, 'write'),
    }
  );
  const jit = parse(jitSchema, response.body, 'the JIT config');

  return { runner: jit.runner, encoded: jit.encoded_jit_config };
};

/**
 * A registration token for a persistent runner, valid for an hour.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @returns {Promise<string>} The token
 */
export const registrationToken = async (client, scope) => {
  const response = await client.request(
    'POST',
    `${scope.base}/actions/runners/registration-token`,
    { need: runnerPermission(scope, 'write') }
  );
  const token = response.body?.token;

  if (typeof token !== 'string' || !/^[\w-]+$/.test(token)) {
    throw invalid(
      'GitHub answered the registration token in an unexpected shape'
    );
  }

  return token;
};

/**
 * The scope's runners whose names start with a prefix: only the ones this
 * node registered. GitHub filters by exact name only, so every page is read
 * until `total_count`. A one-page list keeps its ETag, and null means
 * unchanged; a longer one does not, as page 1's ETag misses changes on
 * later pages.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {{ prefix: string, etag?: string | null }} query - The name prefix
 * and the last ETag
 * @returns {Promise<{ runners: GithubRunner[], etag: string | null,
 * truncated: boolean } | null>} The runners, and whether more were left
 * unread, or null when unchanged
 */
export const listRunners = async (client, scope, query) => {
  /** @type {GithubRunner[]} */
  const runners = [];
  let etag = null;
  let seen = 0;
  let total = 0;
  let pages = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await client.request(
      'GET',
      `${scope.base}/actions/runners?per_page=${PER_PAGE}&page=${page}`,
      {
        etag: page === 1 ? query.etag : null,
        need: runnerPermission(scope, 'read'),
      }
    );

    if (response.status === 304) {
      return null;
    }

    if (page === 1) {
      etag = response.headers.get('etag');
    }

    const list = z.array(runnerSchema).safeParse(response.body?.runners ?? []);

    if (!list.success) {
      throw invalid('GitHub answered the runner list in an unexpected shape');
    }

    runners.push(
      ...list.data.filter(item => item.name.startsWith(query.prefix))
    );
    pages = page;
    seen += list.data.length;
    total = Number(response.body?.total_count ?? seen);

    if (list.data.length < PER_PAGE || seen >= total) {
      break;
    }
  }

  return {
    runners,
    etag: pages === 1 ? etag : null,
    truncated: seen < total,
  };
};

/**
 * Deletes a registration. GitHub refuses (422) one that may hold a job,
 * which counts as busy; one already gone counts as deleted.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {number} id - The runner id
 * @returns {Promise<'deleted' | 'gone' | 'busy'>} What happened
 */
export const deleteRunner = async (client, scope, id) => {
  try {
    await client.request('DELETE', `${scope.base}/actions/runners/${id}`, {
      need: runnerPermission(scope, 'write'),
    });

    return 'deleted';
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return 'gone';
    }

    if (hasErrorCode(error, 'E_CONFLICT')) {
      return 'busy';
    }

    throw error;
  }
};

/**
 * When a runner version stops getting jobs, from GitHub's end-of-life
 * schedule. Null when GitHub has none for it.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {string} version - The runner version
 * @returns {Promise<number | null>} The earliest date, in ms
 */
export const deprecation = async (client, scope, version) => {
  try {
    const response = await client.request(
      'GET',
      `${scope.base}/actions/runners/deprecations/${version}`,
      { need: runnerPermission(scope, 'read') }
    );
    const dates = [
      response.body?.registration_deprecates_at,
      response.body?.runtime_deprecates_at,
    ]
      .map(value => Date.parse(String(value ?? '')))
      .filter(Number.isFinite);

    return dates.length > 0 ? Math.min(...dates) : null;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * The runner archive for Linux on an architecture, with its SHA-256.
 *
 * @param {GithubClient} client - The pool's client
 * @param {GithubScope} scope - The scope
 * @param {string} arch - `x64` or `arm64`
 * @returns {Promise<{ url: string, filename: string, sha256: string,
 * version: string }>} The download
 */
export const runnerDownload = async (client, scope, arch) => {
  const response = await client.request(
    'GET',
    `${scope.base}/actions/runners/downloads`,
    { need: runnerPermission(scope, 'read') }
  );
  const list = z
    .array(
      z.looseObject({
        os: z.string(),
        architecture: z.string(),
        download_url: z.string(),
        filename: z.string(),
        sha256_checksum: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
    )
    .safeParse(response.body);

  if (!list.success) {
    throw invalid(
      'GitHub answered the runner downloads in an unexpected shape'
    );
  }

  const found = list.data.find(
    item => item.os === 'linux' && item.architecture === arch
  );
  const version = /-(\d+\.\d+\.\d+)\.tar\.gz$/.exec(found?.filename ?? '')?.[1];

  if (!found?.sha256_checksum || !version) {
    throw conflict(`GitHub offers no checksummed runner for linux-${arch}`);
  }

  return {
    url: found.download_url,
    filename: found.filename,
    sha256: found.sha256_checksum,
    version,
  };
};
