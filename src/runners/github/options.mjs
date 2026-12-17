import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';

/** @import { RunnerPool } from '../types.d.ts' */
/** @import { GithubCredential, GithubScope } from './types.d.ts' */

const ORG = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const REPO = '[A-Za-z0-9._-]{1,100}';
const SCOPE = new RegExp(`^(?:org:${ORG}|repo:${ORG}/${REPO})$`);

/** A runner label: GitHub allows more, but these survive every shell. */
const label = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][\w.-]{0,49}$/, 'letters, digits, ".", "_" and "-"');

/** A size systemd reads, such as `4G`. */
const size = z.string().regex(/^\d+[KMGT]?$/, 'a size such as 4G');

export const githubOptions = z.strictObject({
  // `org:<org>` or `repo:<owner>/<repo>`.
  scope: z.string().regex(SCOPE, 'org:<org> or repo:<owner>/<repo>'),
  // The runner group, by name. Repository runners take the default group,
  // whatever this says, as repositories have no groups of their own.
  group: z.string().trim().min(1).max(80).default('Default'),
  labels: z.array(label).max(20).default([]),
  // Relative to the runner's own directory, which is wiped after a job.
  workFolder: z
    .string()
    .regex(/^(?!.*(?:^|\/)\.\.(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/, 'relative')
    .default('_work'),
  memory: size.optional(),
  cpu: z
    .string()
    .regex(/^\d+%$/, 'a percentage such as 200%')
    .optional(),
  diskFloorGb: z.number().int().min(1).max(100_000).default(10),
  jobTimeoutMin: z.number().int().min(1).max(7200).default(360),
  // A runner that keeps its registration between jobs: no cleanup
  // between them, so one job can leave something for the next.
  persistent: z.boolean().default(false),
  // Fork pull requests of a public repository run anyone's code.
  allowPublic: z.boolean().default(false),
  // Every member of the enterprise can push to an internal repository.
  allowInternal: z.boolean().default(false),
  // Classic tokens reach every repository the user can: refused unless
  // asked for.
  allowClassicToken: z.boolean().default(false),
  // A git account (GitHub App or token) by id, used instead of the pool's
  // own credential: one place for GitHub credentials.
  account: z
    .string()
    .regex(/^[\w-]{1,100}$/, 'a git account id')
    .nullable()
    .default(null),
});

/**
 * The scope `org:<org>` or `repo:<owner>/<repo>` as its parts and the API
 * path its runner endpoints sit under.
 *
 * @param {string} scope - The scope option
 * @returns {GithubScope} The scope
 */
export const parseScope = scope => {
  if (!SCOPE.test(scope)) {
    throw invalid(
      `scope ${JSON.stringify(scope)} is not org:<org> or repo:<owner>/<repo>`
    );
  }

  if (scope.startsWith('org:')) {
    const org = scope.slice(4);

    return { kind: 'org', owner: org, repo: null, base: `/orgs/${org}` };
  }

  const [owner = '', repo = ''] = scope.slice(5).split('/');

  return { kind: 'repo', owner, repo, base: `/repos/${owner}/${repo}` };
};

const appCredential = z.strictObject({
  type: z.literal('app'),
  // The numeric id, or the client id (`Iv…`) a git account may hold: both
  // sign the App's JWT.
  appId: z.union([
    z.number().int().positive(),
    z.string().regex(/^(?:\d+|Iv[\w.]{1,64})$/),
  ]),
  privateKey: z
    .string()
    .min(64)
    .max(16_384)
    .refine(value => value.includes('PRIVATE KEY-----'), 'a PEM private key'),
  installationId: z.number().int().positive().optional(),
});

const tokenCredential = z.strictObject({
  type: z.literal('token'),
  token: z
    .string()
    .trim()
    .min(20)
    .max(512)
    .regex(/^[\w-]+$/, 'a GitHub token'),
});

export const credentialSchema = z.discriminatedUnion('type', [
  appCredential,
  tokenCredential,
]);

/**
 * Reads a stored GitHub credential: a GitHub App (`{ "type": "app",
 * "appId", "privateKey", "installationId"? }`) or a token. A bare string is
 * a token. Messages never quote the value.
 *
 * @param {string} secret - The stored secret
 * @returns {GithubCredential} The credential
 */
export const parseCredential = secret => {
  let value = /** @type {unknown} */ ({ type: 'token', token: secret.trim() });

  if (secret.trimStart().startsWith('{')) {
    try {
      value = JSON.parse(secret);
    } catch {
      throw invalid('the GitHub credential is not valid JSON');
    }
  }

  const parsed = credentialSchema.safeParse(value);

  if (!parsed.success) {
    throw invalid(
      'the GitHub credential must be a GitHub App ({"type":"app","appId","privateKey"}) or a token',
      parsed.error.issues.map(issue => ({
        path: issue.path,
        message: issue.message,
      }))
    );
  }

  return parsed.data;
};

/**
 * Whether a token carries classic scopes, which reach every repository its
 * user can: a classic personal access token (`ghp_`) or an OAuth app token
 * (`gho_`). Fine-grained tokens start with `github_pat_`, App tokens with
 * `ghs_` or `ghu_`.
 *
 * @param {GithubCredential} credential - The credential
 * @returns {boolean} True for a classic token
 */
export const isClassicToken = credential =>
  credential.type === 'token' && /^gh[po]_/.test(credential.token);

/**
 * Checks a credential against a pool's options: a classic token needs
 * `allowClassicToken`.
 *
 * @param {GithubCredential} credential - The credential
 * @param {{ allowClassicToken: boolean }} options - The pool's options
 * @returns {void}
 */
export const checkCredential = (credential, options) => {
  if (isClassicToken(credential) && !options.allowClassicToken) {
    throw invalid(
      'classic personal access tokens reach every repository of their user: use a GitHub App or a fine-grained token, or set allowClassicToken'
    );
  }
};

/**
 * What a pool's options loosen, for the CLI, the API and the dashboard to
 * show next to it.
 *
 * @param {z.output<typeof githubOptions>} options - The pool's options
 * @returns {string[]} The warnings
 */
export const optionWarnings = options => [
  ...(options.persistent
    ? [
        'persistent runners keep their registration and files between jobs: one job can leave code, credentials or caches for the next, and drain waits for an idle moment',
      ]
    : []),
  ...(options.allowPublic
    ? [
        'allowPublic lets public repositories use these runners: anyone who can open a pull request may run code on this node',
      ]
    : []),
  ...(options.allowInternal
    ? [
        'allowInternal lets internal repositories use these runners: every enterprise member can push to them',
      ]
    : []),
  ...(options.allowClassicToken
    ? [
        'allowClassicToken accepts a classic token, which reaches every repository of its user',
      ]
    : []),
];

/** Options a GitHub pool's registrations are made under. */
const REGISTRATION_OPTIONS = ['scope', 'group'];

/**
 * Refuses to move a GitHub pool to another scope or runner group while
 * anything is registered under the old one: those runners would keep
 * serving the old scope, unseen by the new scope's runner list and its
 * visibility check, and could no longer be deregistered.
 *
 * @param {RunnerPool} pool - The pool as it is
 * @param {Record<string, unknown>} options - Its options after the change
 * @returns {void}
 */
export const refuseRegistrationMove = (pool, options) => {
  const moved = REGISTRATION_OPTIONS.filter(
    key => options[key] !== pool.options[key]
  );

  if (pool.kind !== 'github' || moved.length === 0) {
    return;
  }

  const status = pool.status;
  const settled = ['stopped', 'not-installed', 'unknown', undefined];
  const left = status.registrations ?? 0;

  if (
    pool.desired !== 'stopped' ||
    !settled.includes(status.state) ||
    (status.busy ?? 0) > 0 ||
    left > 0
  ) {
    throw conflict(
      `stop runner pool ${pool.name} and wait until it has deleted its registrations on GitHub before changing its ${moved.join(' or ')} (it is ${status.state ?? 'unknown'}, ${left} registration(s) left)`
    );
  }
};
