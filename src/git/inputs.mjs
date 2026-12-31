import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { githubUser, hostName } from '#services/git.mjs';
import { choice } from '#src/githosts/connection.mjs';

import {
  ACCOUNT_METHODS,
  HOST_TYPES,
  KNOWN_HOSTS,
  SIGNING_KINDS,
} from './constants.mjs';
import {
  generateGpgKey,
  generateSshKey,
  inspectGpgKey,
  sshPublicKeyOf,
} from './keys.mjs';

/** @import { KeyTools } from './keys.mjs' */

/** `POST /git/accounts`: the secret, or `generate` for a new SSH key. */
export const accountBody = z.strictObject({
  label: z.string().trim().min(1).max(64),
  host: hostName,
  hostType: z.enum(HOST_TYPES).optional(),
  apiUrl: z
    .url({ protocol: /^https?$/ })
    .nullable()
    .optional(),
  method: z.enum(ACCOUNT_METHODS),
  permissions: choice.optional(),
  username: z.string().trim().min(1).max(100).nullable().optional(),
  appId: z.string().trim().min(1).max(100).nullable().optional(),
  clientId: z.string().trim().min(1).max(200).nullable().optional(),
  secret: z.string().min(1).max(32_768).optional(),
  generate: z.boolean().default(false),
  expiresAt: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().default(false),
});

/** `POST /git/profiles`: a key to import, or `generate`. */
export const profileBody = z.strictObject({
  name: z.string().trim().min(1).max(64),
  userName: z.string().trim().min(1).max(200),
  userEmail: z.email().max(254),
  signing: z.enum(SIGNING_KINDS).default('none'),
  generate: z.boolean().default(false),
  privateKey: z.string().min(1).max(32_768).optional(),
  publicKey: z.string().trim().min(1).max(16_384).optional(),
  signerSocket: z.string().startsWith('/').nullable().optional(),
  accountId: z.string().min(1).max(100).nullable().optional(),
  githubUser: githubUser.nullable().optional(),
  hosts: z.array(hostName).max(32).optional(),
  isDefault: z.boolean().default(false),
});

/**
 * `POST /git/device`: Vespiary's own device flow with an app's client id, or
 * gh or glab's (`method: 'cli'`), which needs none.
 */
export const deviceBody = z.strictObject({
  label: z.string().trim().min(1).max(64),
  host: hostName,
  hostType: z.enum(['github', 'gitlab']).optional(),
  method: z.enum(['oauth', 'cli']).default('oauth'),
  apiUrl: z
    .url({ protocol: /^https?$/ })
    .nullable()
    .optional(),
  clientId: z.string().trim().min(1).max(200).optional(),
  clientSecret: z.string().min(1).max(500).nullable().optional(),
  scope: z.string().trim().min(1).max(500).nullable().optional(),
  permissions: choice.optional(),
  accountId: z.string().min(1).max(100).optional(),
  isDefault: z.boolean().default(false),
});

/** `PATCH /git/accounts/:id`. */
export const accountPatch = z.strictObject({
  label: z.string().trim().min(1).max(64).optional(),
  apiUrl: z
    .url({ protocol: /^https?$/ })
    .nullable()
    .optional(),
  username: z.string().trim().min(1).max(100).nullable().optional(),
  clientId: z.string().trim().min(1).max(200).nullable().optional(),
  secret: z.string().min(1).max(32_768).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional(),
});

/** `PATCH /git/profiles/:id`. */
export const profilePatch = profileBody.partial().extend({
  expectedUpdatedAt: z.number().int().optional(),
  publicKey: profileBody.shape.publicKey.nullable(),
  signing: profileBody.shape.signing.removeDefault().optional(),
  generate: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

/**
 * The type of a host: what the caller said, else what Vespiary knows of it.
 *
 * @param {string} host - The host
 * @param {string | undefined} given - The type the caller gave
 * @returns {z.output<typeof accountBody>['hostType'] & string} The type
 */
export const hostTypeOf = (host, given) => {
  if (given) {
    return /** @type {any} */ (given);
  }

  const known = KNOWN_HOSTS[/** @type {keyof typeof KNOWN_HOSTS} */ (host)];
  if (!known) {
    throw invalid(
      `say which kind of host ${host} is (github, gitlab, gitea or generic)`
    );
  }

  return /** @type {any} */ (known.type);
};

/**
 * Turns an account request into what the git service stores: a generated or
 * imported SSH key gets its public half.
 *
 * @param {KeyTools} tools - The key binaries
 * @param {unknown} body - The request body
 * @returns {Promise<Record<string, unknown>>} The account input
 */
export const accountInput = async (tools, body) => {
  const {
    generate,
    permissions: _permissions,
    ...data
  } = parseInput(accountBody, body, 'git account');
  const hostType = hostTypeOf(data.host, data.hostType);
  let secret = data.secret ?? null;
  let publicKey = null;
  if (data.method === 'ssh') {
    if (generate) {
      const pair = await generateSshKey(tools, `vespiary ${data.label}`);
      secret = pair.privateKey;
      publicKey = pair.publicKey;
    } else if (secret) {
      publicKey = await sshPublicKeyOf(tools, secret);
    }
  } else if (generate) {
    throw invalid('only SSH accounts can generate their key');
  } else if (data.method === 'cli') {
    throw invalid(
      'gh and glab accounts are added by signing in: vespiary git accounts add <label> --host <host> --cli-login'
    );
  }

  return { ...data, hostType, secret, publicKey };
};

/**
 * Turns a profile request into what the git service stores: a generated or
 * imported key, with its public half and fingerprint.
 *
 * @param {KeyTools} tools - The key binaries
 * @param {unknown} body - The request body
 * @param {{ signerPublicKey: string | null, signerSocket: string }} signer
 * - This node's signer, the default for `signer` profiles
 * @returns {Promise<{ name: string; userName: string; userEmail: string; signing: 'none' | 'ssh' | 'signer' | 'gpg'; isDefault: boolean; publicKey?: string | undefined; signerSocket?: string | null | undefined; accountId?: string | null | undefined; githubUser?: string | null | undefined; hosts?: string[] | undefined; } | { publicKey: string | null; signerSocket: string; name: string; userName: string; userEmail: string; signing: 'none' | 'ssh' | 'signer' | 'gpg'; isDefault: boolean; accountId?: string | null | undefined; githubUser?: string | null | undefined; hosts?: string[] | undefined; } | { secret: string | undefined; publicKey: string; name: string; userName: string; userEmail: string; signing: 'none' | 'ssh' | 'signer' | 'gpg'; isDefault: boolean; signerSocket?: string | null | undefined; accountId?: string | null | undefined; githubUser?: string | null | undefined; hosts?: string[] | undefined; } | { secret: string | undefined; publicKey: string; keyId: string; name: string; userName: string; userEmail: string; signing: 'none' | 'ssh' | 'signer' | 'gpg'; isDefault: boolean; signerSocket?: string | null | undefined; accountId?: string | null | undefined; githubUser?: string | null | undefined; hosts?: string[] | undefined; }>}
 * A service input carrying the applicable key or external signer details.
 */
export const profileInput = async (tools, body, signer) => {
  const { generate, privateKey, ...data } = parseInput(
    profileBody,
    body,
    'git profile'
  );
  if (data.signing === 'signer') {
    return {
      ...data,
      publicKey: data.publicKey ?? signer.signerPublicKey,
      signerSocket: data.signerSocket ?? signer.signerSocket,
    };
  }

  if (data.signing === 'none') {
    return data;
  }

  if (!generate && !privateKey) {
    throw invalid('generate a key or import one (privateKey)');
  }

  if (data.signing === 'ssh') {
    if (generate) {
      const pair = await generateSshKey(tools, data.userEmail);

      return { ...data, secret: pair.privateKey, publicKey: pair.publicKey };
    }

    const publicKey = await sshPublicKeyOf(
      tools,
      /** @type {string} */ (privateKey)
    );

    return { ...data, secret: privateKey, publicKey };
  }

  if (generate) {
    const key = await generateGpgKey(tools, {
      name: data.userName,
      email: data.userEmail,
    });

    return {
      ...data,
      secret: key.privateKey,
      publicKey: key.publicKey,
      keyId: key.keyId,
    };
  }

  const key = await inspectGpgKey(tools, /** @type {string} */ (privateKey));

  return {
    ...data,
    secret: privateKey,
    publicKey: key.publicKey,
    keyId: key.keyId,
  };
};
