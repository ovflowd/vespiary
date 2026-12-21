import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { INSTALLABLE_AGENTS } from '#web/lib/constants.mjs';
import { TERMS, settingsConnections } from '#web/lib/terms.mjs';

import { fromJson } from './utils.mjs';

/** @import { ServiceDeps, Services } from './types.d.ts' */

const namespace = 'integration.challenges';
const receiptsNamespace = 'integration.terms';
const lifetime = 10 * 60_000;

/** @typedef {{kind:string,version:string,session:string}} Binding */
/** @typedef {{challengeId:string,via:string,person:string,personId:string|null,termsAccepted:true,kind:string,version:string}} Receipt */

/** @param {ServiceDeps['store']} store - Installation database */
export const receiptVersions = async store => {
  const rows = await store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [receiptsNamespace]
  );
  return new Map(
    rows.map(row => [String(row.key), fromJson(row.value, null)?.version])
  );
};

/** Software installs can reuse any owner review of this provider. Connections
 * still need their own receipts.
 * @param {Map<string,string>} versions - Installation receipts
 * @param {string} kind - Provider
 */
export const installVersion = (versions, kind) => {
  let previous;
  for (const [key, version] of versions) {
    if (key.startsWith(`${kind}:`)) {
      if (version === TERMS[kind]?.version) {
        return version;
      }
      previous = version;
    }
  }
  return previous;
};

/** Only installable agents can leave software behind after disconnection.
 * @param {Map<string,string>} versions - Saved receipts
 * @param {string} kind - Integration kind
 */
export const standaloneReviewVersion = (versions, kind) =>
  INSTALLABLE_AGENTS.includes(kind)
    ? installVersion(versions, kind)
    : versions.get(`${kind}:install`);

/** @param {string} kind - Provider awaiting an owner review */
export const changedTermsMessage = kind => {
  const policy = TERMS[kind];
  return `${policy.name} terms changed. An owner must review version ${policy.version} in the dashboard before updating this software.`;
};

/** Keep receipts beyond the lifetime of a challenge or audit entry.
 * @param {Pick<ServiceDeps,'clock'|'tx'|'store'>} deps - Transaction and store
 * @param {Services['kv']} kv - Shared storage
 */
const receiptsStore = ({ clock, tx, store }, kv) => ({
  /** Publish only after the receipt is durable, including settings and CLI reviews.
   * @param {Receipt} receipt - Verified acceptance
   * @param {string} ref - Connection id
   */
  record(receipt, ref) {
    return tx.run(async () => {
      const { kind } = receipt;
      await kv.set(receiptsNamespace, `${kind}:${ref}`, {
        ...receipt,
        at: clock.now(),
      });
      tx.append('integration.terms', null, { kind });
    });
  },
  /** Read the versions together so a bell poll costs one query for all receipts. */
  async versions() {
    return receiptVersions(store);
  },
});

/** Share challenges across daemon replicas and commit each review with its audit.
 * @param {ServiceDeps} deps - Store dependencies
 * @param {Pick<Services,'kv'|'audit'>} services - Shared storage
 */
export const createTermsService = ({ clock, tx, store }, { kv, audit }) => ({
  ...receiptsStore({ clock, tx, store }, kv),
  /** @param {Binding} binding - Policy and authenticated session */
  async issue(binding) {
    const now = clock.now();
    const challengeId = randomToken();
    const expiresAt = now + lifetime;
    await kv.prune(namespace, now - lifetime);
    await kv.set(namespace, challengeId, { ...binding, expiresAt });
    return {
      challengeId,
      kind: binding.kind,
      termsVersion: binding.version,
      expiresAt,
    };
  },
  /** @param {string} session - Authenticated session
   * @param {Receipt[]} receipts - One per reviewed kind in the submission
   */
  consume(session, receipts) {
    return tx.run(async () => {
      for (const receipt of receipts) {
        const { challengeId, kind, version } = receipt;
        const challenge = await kv.get(namespace, challengeId);
        if (!challenge || challenge.expiresAt <= clock.now()) {
          throw conflict('Unknown or expired terms challenge');
        }
        if (challenge.session !== session) {
          throw forbidden('Terms challenge belongs to another session');
        }
        if (challenge.kind !== kind || challenge.version !== version) {
          throw conflict('Terms challenge does not match the reviewed terms');
        }
        if (challenge.used) {
          throw conflict('this acknowledgement was already used');
        }
        const claimed = await kv.compareAndSet(
          namespace,
          challengeId,
          challenge,
          { ...challenge, used: true }
        );
        if (!claimed) {
          throw conflict('this acknowledgement was already used');
        }
        await audit.record({
          actor: receipt.personId ?? receipt.person,
          actorPersonId: receipt.personId,
          via: receipt.via,
          action: 'integration.terms',
          target: kind,
          data: receipt,
        });
      }
    });
  },
});

/** @param {import('#services/types.d.ts').Services} services - Store
 * @param {{kind:string,ref:string}} item - Integration
 * @param {boolean} admin - Whether the caller can open People
 */
export const currentReceipt = async (services, item, admin) => {
  const receipt = await services.kv.get(
    receiptsNamespace,
    `${item.kind}:${item.ref}`
  );
  return receipt && receipt.version === TERMS[item.kind]?.version
    ? {
        person: receipt.person,
        ...(admin && receipt.personId && { personId: receipt.personId }),
        at: receipt.at,
        version: receipt.version,
        kind: item.kind,
      }
    : null;
};

/**
 * Project only the review targets, without loading test results or resolving
 * project dependencies on every bell poll. A CI pool also has a runner card.
 * @param {Services} services - Current connections
 */
const reviewTargets = async services => {
  const [accounts, git, remotes, pools, settings] = await Promise.all([
    services.accounts.list(),
    services.git.listAccounts(),
    services.fileRemotes.list(),
    services.runners.listPools(),
    services.settings.getAll(),
  ]);
  return [
    ...accounts.map(a => ({
      group: 'agent',
      kind: a.provider,
      ref: a.id,
      name: a.label,
    })),
    ...git.map(a => ({
      group: 'git',
      kind: a.hostType === 'generic' ? 'git' : a.hostType,
      ref: a.id,
      name: a.label,
    })),
    ...remotes.map(r => ({
      group: 'file',
      kind: r.kind,
      ref: r.id,
      name: r.name,
    })),
    ...pools.map(p => ({
      group: 'runner',
      kind: p.kind === 'github' ? 'github-actions' : p.kind,
      ref: p.id,
      name: p.name,
    })),
    ...settingsConnections(settings).map(({ kind, ref }) => ({
      group: kind === 'mlx' || kind === 'ollama' ? 'agent' : 'chat',
      kind,
      ref,
      name:
        settings.messaging.channels.find(
          c => c.id === ref && c.platform === kind
        )?.label || ref,
    })),
  ];
};

/**
 * Verify a current terms acceptance initiated by this decision's owner.
 * @param {Services} services - Current connections and receipts
 * @param {string} id - Integration's public review id
 * @param {string} person - Authenticated owner id
 * @param {number} since - Decision creation time
 */
export const verifyDecisionTerms = async (services, id, person, since) => {
  const targets = await reviewTargets(services);
  const target = targets.find(item => `${item.group}:${item.ref}` === id);
  if (!target) {
    return false;
  }
  const receipt = await currentReceipt(services, target, true);
  return Boolean(receipt?.personId === person && Number(receipt.at) >= since);
};

/** @param {Services} services - Current connections and shared receipts */
export const pendingReviews = async services => {
  const targets = await reviewTargets(services);
  const versions = await services.terms.versions();
  const pending = [];
  for (const target of targets) {
    const { group, kind, ref, name } = target;
    if (!Object.hasOwn(TERMS, kind)) {
      continue;
    }
    if (versions.get(`${kind}:${ref}`) !== TERMS[kind].version) {
      pending.push({
        id: `${group}:${ref}`,
        kind,
        name,
        version: TERMS[kind].version,
      });
    }
  }
  for (const kind of Object.keys(TERMS)) {
    const acknowledged = standaloneReviewVersion(versions, kind);
    if (
      acknowledged &&
      acknowledged !== TERMS[kind].version &&
      !targets.some(target => target.kind === kind)
    ) {
      pending.push({
        id: `install:${kind}`,
        kind,
        name: 'Installed software',
        version: TERMS[kind].version,
      });
    }
  }
  return pending;
};
