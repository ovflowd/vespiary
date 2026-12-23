import { existsSync } from 'node:fs';

import { invalid } from '#core/errors.mjs';
import { changedTermsMessage, installVersion } from '#services/terms.mjs';
import { statement, termsFor } from '#web/lib/terms.mjs';

import { initHome } from './init/config-file.mjs';
import {
  savedReviews,
  remainingReviews,
  installationTarget,
} from './install-reviews.mjs';

/** @param {ReturnType<typeof termsFor>} policy - Terms shown by the CLI */
export const termsDetails = policy =>
  [
    policy.name,
    `Check the current terms. Version ${policy.version}.`,
    policy.notes,
    ...new Set([policy.terms, policy.usage, policy.guidance]),
  ]
    .filter(Boolean)
    .join(' ');

/** @param {import('./types.d.ts').CommandContext} ctx - Caller
 * @param {string} kind - Integration kind
 * @param {boolean} [interactive] - May ask a question
 */
const review = async (
  ctx,
  kind,
  interactive = ctx.interactive && !ctx.opts.json
) => {
  const policy = termsFor(kind);
  let accepted = ctx.opts.acceptTerms === true;
  const details = termsDetails(policy);
  if (accepted) {
    ctx.out.info(details);
  }
  if (!accepted && interactive) {
    ctx.prompt.info(details);
    accepted = await ctx.prompt.confirm({
      message: statement(policy),
      initialValue: false,
    });
  }
  if (!accepted) {
    throw invalid(`${details} Acknowledge with --accept-terms`);
  }
  return { accepted, termsVersion: policy.version };
};

/** @param {import('./types.d.ts').CommandContext} ctx - Caller
 * @param {import('./types.d.ts').InitInput} input - Resolved flags and seed
 * @param {boolean} interactive - May ask questions
 */
export const reviewInit = async (ctx, input, interactive) => {
  let kinds = remainingReviews(input, null, ctx.out.warn);
  if (kinds.size) {
    const saved = await savedReviews(
      initHome(input, ctx.io.env),
      ctx.io.env,
      input
    );
    if (saved) {
      kinds = remainingReviews(input, saved, ctx.out.warn);
    }
  }
  return reviewKinds(ctx, kinds, interactive);
};

/** @param {import('./types.d.ts').CommandContext} ctx - Caller
 * @param {Set<string>} kinds - Selected services
 * @param {boolean} [interactive] - May ask questions
 */
export const reviewKinds = async (ctx, kinds, interactive) => {
  /** @type {Map<string,Awaited<ReturnType<typeof review>>>} */
  const reviews = new Map();
  for (const kind of kinds) {
    const receipt = await review(ctx, kind, interactive);
    reviews.set(kind, receipt);
  }
  return reviews;
};

/** @param {import('./types.d.ts').Client} client - Daemon
 * @param {string} kind - Reviewed service
 * @param {Awaited<ReturnType<typeof review>>} receipt - Version shown locally
 */
export const challenged = async (client, kind, receipt) => {
  const { challengeId } = await client.post('/integrations/terms/challenge', {
    kind,
  });
  return { ...receipt, challengeId };
};

/** @param {import('./types.d.ts').CommandContext} ctx - Caller
 * @param {string} kind - Selected integration
 */
export const askTerms = async (ctx, kind) => {
  const receipt = await review(ctx, kind);
  const client = await ctx.client();
  return challenged(client, kind, receipt);
};

/** A first install can precede the daemon and its store.
 * @param {import('./types.d.ts').CommandContext} ctx - Caller
 */
export const termsClient = async ctx => {
  const client = await ctx.client();
  return client.target.kind === 'socket' && !existsSync(client.target.socket)
    ? null
    : client;
};

/** @param {import('./types.d.ts').CommandContext} ctx - Installer
 * @param {string} kind - Local software
 */
const installation = async (ctx, kind) => {
  const env = ctx.io.env;
  const { client, home } = await installationTarget(ctx);
  const offline =
    client.target.kind === 'socket' && !existsSync(client.target.socket);
  if (
    client.target.kind === 'socket' &&
    (home || (!env.VESPIARY_SOCKET && !ctx.opts.socket))
  ) {
    const saved = await savedReviews(home, env, undefined, [kind]);
    const version = saved && installVersion(saved.versions, kind);
    if (
      saved?.upgrades.includes(kind) &&
      (version || offline || !ctx.opts.acceptTerms)
    ) {
      return {
        client,
        version,
        upgrade: true,
      };
    }
  }
  let challenge;
  if (!offline) {
    challenge = await client.post('/integrations/terms/challenge', { kind });
  }
  const version = challenge?.acknowledgedVersion;
  return { client, version, challenge };
};

/** @param {import('./types.d.ts').CommandContext} ctx - Installer
 * @param {string} kind - Local software
 */
export const installTerms = async (ctx, kind) => {
  const { client, version, challenge, upgrade } = await installation(ctx, kind);
  const policy = termsFor(kind);
  if (version === policy.version) {
    return;
  }
  if (version || upgrade) {
    ctx.out.warn(changedTermsMessage(kind));
    return;
  }
  const receipt = await review(ctx, kind);
  if (!challenge) {
    throw invalid('Start the target daemon to record terms acknowledgement');
  }
  await client.post('/integrations/terms/install', {
    kind,
    ...receipt,
    challengeId: challenge.challengeId,
  });
};
