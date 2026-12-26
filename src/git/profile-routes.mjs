import { audit } from '#api/audit.mjs';
import { authOf, sessionPerson } from '#api/auth/caller.mjs';
import { validate } from '#api/validation.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { publicView } from '#services/git.mjs';

import { checkProfile } from './checks.mjs';
import { profileInput, profilePatch } from './inputs.mjs';
import { keyTools } from './keys.mjs';
import { checkDeps, idParams } from './manage-inputs.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { z } from 'zod' */
/** @import { GitRouteContext } from './routes.mjs' */

/**
 * Resolves signing options against this node's executor settings.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {unknown} body - A complete profile request
 * @returns {ReturnType<typeof profileInput>} The service input
 */
const prepareProfile = async (ctx, body) => {
  const executor = await ctx.services.settings.get('executor');

  return profileInput(keyTools(ctx.host), body, {
    signerPublicKey: executor.signing.publicKey,
    signerSocket: executor.signing.socket,
  });
};

/**
 * Adds a profile (admin), generating or importing its key.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The profile with its public key (201)
 */
export const addProfile = async (ctx, request, reply) => {
  const input = await prepareProfile(ctx, request.body);
  const profile = await ctx.services.git.createProfile(
    input,
    sessionPerson(authOf(request))
  );
  await audit(ctx.services, request, {
    action: 'git.profile.create',
    target: profile.id,
    data: { name: profile.name, signing: profile.signing },
  });
  reply.status(201);

  return publicView(profile);
};

/**
 * Rejects key options a signing kind cannot use.
 *
 * @param {string} signing - Effective signing kind
 * @param {z.infer<typeof profilePatch>} patch - Requested changes
 * @returns {boolean} Whether Vespiary holds the key
 */
const validateSigning = (
  signing,
  { generate, privateKey, publicKey, signerSocket }
) => {
  if (generate && privateKey) {
    throw invalid('choose either generate or privateKey');
  }
  const held = signing === 'ssh' || signing === 'gpg';
  if (!held && (generate || privateKey)) {
    throw invalid('only ssh and gpg profiles can import or generate a key');
  }
  if (
    signing !== 'signer' &&
    (publicKey !== undefined || signerSocket !== undefined)
  ) {
    throw invalid('only signer profiles accept a public key or signer socket');
  }

  return held;
};

/**
 * Changes a profile (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The profile
 */
export const updateProfile = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const patch = validate(profilePatch, request.body, 'body');
  const current = await ctx.services.git.getProfile(id);
  const {
    expectedUpdatedAt = current.updatedAt,
    signing = current.signing,
    generate,
    privateKey,
    publicKey,
    signerSocket,
    ...changes
  } = patch;
  if (expectedUpdatedAt !== current.updatedAt) {
    throw conflict('Git profile changed. Reload it and retry your edit.');
  }
  const held = validateSigning(signing, patch);
  let replacement;
  if (
    signing !== current.signing ||
    generate ||
    privateKey ||
    (publicKey !== undefined && publicKey !== current.publicKey)
  ) {
    const keepSigner = signing === 'signer' && current.signing === signing;
    replacement = await prepareProfile(ctx, {
      name: current.name,
      userName: current.userName,
      userEmail: current.userEmail,
      ...changes,
      signing,
      generate: generate ?? (held && !privateKey),
      privateKey,
      publicKey: publicKey ?? undefined,
      signerSocket:
        signerSocket === undefined && keepSigner
          ? current.signerSocket
          : signerSocket,
    });
  }
  const profile = await ctx.services.git.updateProfile(
    current.id,
    { ...changes, expectedUpdatedAt, signerSocket, replacement },
    sessionPerson(authOf(request))
  );
  await audit(ctx.services, request, {
    action: 'git.profile.update',
    target: profile.id,
    data: { fields: Object.keys(patch) },
  });

  return publicView(profile);
};

/**
 * Removes a profile and its key (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const removeProfile = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  await ctx.services.git.removeProfile(id);
  await audit(ctx.services, request, {
    action: 'git.profile.delete',
    target: id,
  });
  reply.status(204);
};

/**
 * Checks a profile's key is registered on its host.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
export const checkProfileRoute = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  return checkProfile(checkDeps(ctx), id);
};

/**
 * Lists profiles.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The profiles
 */
export const listProfiles = async ctx => {
  const profiles = await ctx.services.git.listProfiles();

  return { profiles: profiles.map(publicView) };
};
