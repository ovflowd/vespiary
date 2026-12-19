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
  const seed = input.file?.bootstrap.seed;
  const kinds = new Set([
    ...[...input.accounts, ...(seed?.accounts ?? [])].map(item =>
      String(item.provider)
    ),
    ...input.channels.map(item => item.platform),
    ...settingsConnections(input).map(item => item.kind),
    ...settingsConnections(seed?.settings).map(item => item.kind),
    ...(input.installAgents ?? []).map(item => item.name),
  ]);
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
export const installTerms = async (ctx, kind) => {
  const receipt = await review(ctx, kind);
  const client = await ctx.client();
  const body = await challenged(client, kind, receipt);
  await client.post('/integrations/terms/install', { kind, ...body });
};
