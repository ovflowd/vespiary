import { existsSync } from 'node:fs';

import { invalid } from '#core/errors.mjs';
import { statement, termsFor, settingsConnections } from '#web/lib/terms.mjs';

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
 */
const review = async (ctx, kind) => {
  const policy = termsFor(kind);
  let accepted = ctx.opts.acceptTerms === true;
  const details = termsDetails(policy);
  if (accepted) {
    ctx.out.info(details);
  }
  if (!accepted && ctx.interactive && !ctx.opts.json) {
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
 */
export const reviewInit = async (ctx, input) => {
  const seed = input.file?.bootstrap.seed;
  const kinds = new Set([
    ...[...input.accounts, ...(seed?.accounts ?? [])].map(item =>
      String(item.provider)
    ),
    ...input.channels.map(item => item.platform),
    ...settingsConnections(input).map(item => item.kind),
    ...settingsConnections(seed?.settings).map(item => item.kind),
  ]);
  return reviewKinds(ctx, kinds);
};

/** @param {import('./types.d.ts').CommandContext} ctx - Caller
 * @param {Set<string>} kinds - Selected services
 */
export const reviewKinds = async (ctx, kinds) => {
  /** @type {Map<string,Awaited<ReturnType<typeof review>>>} */
  const reviews = new Map();
  for (const kind of kinds) {
    const receipt = await review(ctx, kind);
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

/**
 * A reminder is optional on older daemons and must never fail an install.
 * @param {import('./types.d.ts').Client} client - Local daemon
 * @returns {Promise<PendingReview[]>} Connections awaiting review
 */
export const pendingConnections = async client => {
  try {
    const { reviews } = await client.request('GET', '/notifications', {
      query: { limit: 1 },
      signal: AbortSignal.timeout(1500),
    });
    return reviews.filter(
      (/** @type {PendingReview} */ item) =>
        typeof item?.id === 'string' && typeof item.kind === 'string'
    );
  } catch {
    return [];
  }
};

/** @typedef {{id:string,kind:string}} PendingReview */

/** @param {PendingReview[]} reviews - Connections awaiting review */
export const reviewHint = reviews => {
  const names = reviews.map(({ id, kind }) => `${kind} (${id})`);
  const jobs = reviews.some(item => item.id.startsWith('agent:'))
    ? ' Affected jobs are waiting for terms acknowledgement.'
    : '';
  return `Terms review needed for ${names.join(', ')}. Review in Integrations.${jobs}`;
};

/** @param {import('./types.d.ts').CommandContext} ctx - Successful local install */
export const remindAfterInstall = async ctx => {
  if (ctx.opts.json || ctx.io.env.VESPIARY_URL) {
    return;
  }
  try {
    const client = await termsClient(ctx);
    if (client) {
      const pending = await pendingConnections(client);
      if (pending.length) {
        ctx.out.info(reviewHint(pending));
      }
    }
  } catch {
    // Installing standalone software also works without a configured home.
  }
};
