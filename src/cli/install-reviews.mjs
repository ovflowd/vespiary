import { modelChanged } from '#integrations/terms.mjs';
import { changedTermsMessage, installVersion } from '#services/terms.mjs';
import { settingsConnections, termsFor } from '#web/lib/terms.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { InitInput } from './types.d.ts' */
/** @import { savedReviews } from '#services/installation-reviews.mjs' */

/** Resolve the same connection references before and after seeding.
 * @param {InitInput} input - Requested setup
 * @param {Row[]} accounts - Target accounts
 * @returns {{ kind: string; ref?: string }[]} Connection kinds and their known references.
 */
export const initConnections = (input, accounts) => {
  const seed = input.file?.bootstrap.seed;
  const specs = [...input.accounts, ...(seed?.accounts ?? [])];
  return [
    ...input.channels.map(item => ({ kind: item.platform, ref: item.id })),
    ...settingsConnections(input),
    ...settingsConnections(seed?.settings),
    ...specs.map(spec => ({
      kind: String(spec.provider),
      ref: accounts.find(
        row => row.provider === spec.provider && row.label === spec.label
      )?.id,
    })),
  ];
};

/** @param {{kind:string,ref?:string}} connection - Requested connection
 * @param {NonNullable<Awaited<ReturnType<typeof savedReviews>>>} saved - Target
 * @returns {boolean} Whether the target already contains this connection.
 */
const isSaved = ({ kind, ref }, { accounts, connections }) =>
  accounts.some(item => item.id === ref && item.provider === kind) ||
  connections.some(item => item.kind === kind && item.ref === ref);

/** Without --force a saved section keeps its models.
 * @param {string} kind - Selected service
 * @param {InitInput} input - Requested setup
 * @param {any} providers - Saved section, if any
 * @returns {ReturnType<typeof modelChanged>} Truthy when the desired model requires a fresh review.
 */
const changesModel = (kind, input, providers) =>
  (input.force || !providers) &&
  modelChanged(
    kind,
    input.file?.bootstrap.seed?.settings?.providers,
    providers
  );

/** Replaying an existing connection or updating installed software does
 * not authorize a new version. New connections, first installs and other local
 * models still need explicit consent.
 * @param {InitInput} input - Requested setup
 * @param {Awaited<ReturnType<typeof savedReviews>>} saved - Target receipts
 * @param {(text:string)=>void} warn - Update notices
 * @returns {Set<string>} The kinds that still need consent.
 */
export const remainingReviews = (input, saved, warn) => {
  const connections = initConnections(input, saved?.accounts ?? []);
  const kinds = new Set([
    ...connections.map(item => item.kind),
    ...(input.installAgents ?? []).map(agent => agent.name),
  ]);
  if (!saved) {
    return kinds;
  }
  const { versions } = saved;
  for (const kind of kinds) {
    const matches = connections.filter(entry => entry.kind === kind);
    if (
      (!matches.length && !saved.upgrades.includes(kind)) ||
      changesModel(kind, input, saved.providers) ||
      matches.some(entry => !isSaved(entry, saved))
    ) {
      continue;
    }
    const version = installVersion(versions, kind);
    kinds.delete(kind);
    const policy = termsFor(kind);
    if (
      (version && version !== policy.version) ||
      matches.some(
        ({ ref }) => versions.get(`${kind}:${ref}`) !== policy.version
      )
    ) {
      warn(changedTermsMessage(kind));
    }
  }
  return kinds;
};
