import { existsSync } from 'node:fs';

import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import { changedTermsMessage, installVersion } from '#services/terms.mjs';
import { statement, termsFor } from '#web/lib/terms.mjs';

import { initHome } from './init/config-file.mjs';
import {
  savedReviews,
  remainingReviews,
  installationTarget,
  upgradesOf,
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

/** What the store at the target knows, read directly by its owner.
 * @param {import('./types.d.ts').CommandContext} ctx - Installer
 * @param {string} kind - Local software
 * @param {string|undefined} home - Target data directory
 * @param {boolean} offline - Whether the daemon is stopped
 */
const savedInstallation = async (ctx, kind, home, offline) => {
  const { env } = ctx.io;
  if (!home && (env.VESPIARY_SOCKET || ctx.opts.socket)) {
    return null;
  }
  const saved = await savedReviews(home, env, undefined, [kind]);
  const version = saved && installVersion(saved.versions, kind);
  return saved?.upgrades.includes(kind) &&
    (version || offline || !ctx.opts.acceptTerms)
    ? { version, upgrade: true }
    : null;
};

/** @param {import('./types.d.ts').CommandContext} ctx - Installer
 * @param {string} kind - Local software
 */
const installation = async (ctx, kind) => {
  const { client, home } = await installationTarget(ctx);
  const { target } = client;
  const local = target.kind === 'socket';
  const offline = target.kind === 'socket' && !existsSync(target.socket);
  const root = isRoot();
  if (local && !root) {
    const saved = await savedInstallation(ctx, kind, home, offline);
    if (saved) {
      return { client, ...saved };
    }
  }
  let challenge;
  if (!offline) {
    challenge = await client.post('/integrations/terms/challenge', { kind });
  }
  const version = challenge?.acknowledgedVersion;
  if (!root) {
    return { client, version, challenge };
  }
  // Root never opens the store: it goes by the reviews a running daemon
  // reports and the software already on this computer.
  const installed = await upgradesOf(new Map(), [kind], ctx.io.env);
  const upgrade = installed.length > 0 && (offline || !ctx.opts.acceptTerms);
  return { client, version, challenge, upgrade, offline };
};

/** @param {import('./types.d.ts').CommandContext} ctx - Installer
 * @param {string} kind - Local software
 */
export const installTerms = async (ctx, kind) => {
  const { client, version, challenge, upgrade, offline } = await installation(
    ctx,
    kind
  );
  const policy = termsFor(kind);
  if (version === policy.version) {
    return;
  }
  if (upgrade && offline) {
    ctx.out.warn(
      `the daemon is stopped, so which ${policy.name} terms its owner reviewed is unknown. The dashboard asks on next use where a review is missing.`
    );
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
