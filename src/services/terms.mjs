import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { fromJson } from '#store/columns.mjs';
import { INSTALLABLE_AGENTS } from '#web/lib/constants.mjs';
import { TERMS, settingsConnections } from '#web/lib/terms.mjs';

/** @import { ServiceDeps, Services } from './types.d.ts' */

/** @param {string} kind - Provider id
 * @returns {boolean} Whether the provider's models run on this computer. */
export const localRuntime = kind => LOCAL_PROVIDER_IDS.some(id => id === kind);

const namespace = 'integration.challenges';
const receiptsNamespace = 'integration.terms';
const lifetime = 10 * 60_000;

/** @typedef {{kind:string,version:string,session:string}} Binding */
/** @typedef {{challengeId:string,via:string,person:string,personId:string|null,termsAccepted:true,kind:string,version:string}} Receipt */

/** @param {ServiceDeps['store']} store - Installation database
 * @returns {Promise<Map<string, string>>} Accepted version by receipt key. */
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
 * @returns {string | undefined} The current version if accepted anywhere, else
 * the last one found.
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
 * @returns {string | undefined} Version reviewed for the software itself.
 */
export const standaloneReviewVersion = (versions, kind) =>
  INSTALLABLE_AGENTS.includes(kind)
    ? installVersion(versions, kind)
    : versions.get(`${kind}:install`);

/** @param {string} kind - Provider awaiting an owner review
 * @returns {string} Message telling the person a new review is waiting. */
export const changedTermsMessage = kind => {
  const policy = TERMS[kind];
  return `${policy.name} terms changed. Version ${policy.version} is pending. The dashboard will notify an owner on next use.`;
};

const requested = 'integration.review';

/** Persist the pending version without making installation count as use.
 * @param {ServiceDeps['store']} store - Target home
 * @param {Map<string,string>} versions - Receipts including historical installs
 * @param {string[]} [installs] - Upgraded software without a connection
 */
export const deferReviews = async (store, versions, installs = []) => {
  const keys = new Set([
    ...versions.keys(),
    ...installs.map(kind => `${kind}:install`),
  ]);
  for (const key of keys) {
    const [kind] = key.split(':');
    const version = TERMS[kind]?.version;
    if (
      !version ||
      versions.get(key) === version ||
      (key === `${kind}:install` && installVersion(versions, kind) === version)
    ) {
      continue;
    }
    const previous = await store.get(
      'SELECT value FROM kv WHERE namespace = ? AND key = ?',
      [requested, key]
    );
    if (fromJson(previous?.value, null)?.version !== version) {
      await store.run(
        `INSERT INTO kv(namespace,key,value,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(namespace,key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE kv.value = ?`,
        [
          requested,
          key,
          JSON.stringify({ version }),
          Date.now(),
          previous?.value ?? null,
        ]
      );
    }
  }
};

/** Keep attempts separate from consent. A new version needs a new attempt.
 * @param {Services['kv']} kv - Shared storage
 * @param {string} kind - Provider
 * @param {string} ref - Connection or standalone installation
 * @param {boolean} [recordUse] - False when advertising satellite availability
 * @returns {Promise<boolean>} False while the current version is unaccepted.
 */
export const readyForUse = async (kv, kind, ref, recordUse = true) => {
  const policy = TERMS[kind];
  if (!Object.hasOwn(TERMS, kind)) {
    return true;
  }
  const key = `${kind}:${ref}`;
  const receipt = await kv.get(receiptsNamespace, key);
  if (receipt?.version === policy.version) {
    return true;
  }
  if (!recordUse) {
    return false;
  }
  const previous = await kv.get(requested, key);
  if (previous?.version !== policy.version || !previous.used) {
    await kv.compareAndSet(requested, key, previous, {
      version: policy.version,
      used: true,
    });
  }
  return false;
};

/** Testing a connection again is a use of it: terms accepted for it before
 * have to be the current ones.
 * @param {Services['kv']} kv - Shared storage
 * @param {string} kind - Provider
 * @param {string} ref - Connection
 * @returns {Promise<void>} Refused, and noted for the owner, until reviewed
 */
export const assertStillReviewed = async (kv, kind, ref) => {
  const prior = await kv.get(receiptsNamespace, `${kind}:${ref}`);
  if (!prior) {
    return;
  }
  const ready = await readyForUse(kv, kind, ref);
  if (!ready) {
    throw conflict('Review the integration terms in the dashboard');
  }
};

/** Keep receipts beyond the lifetime of a challenge or audit entry.
 * @param {Pick<ServiceDeps,'clock'|'tx'|'store'>} deps - Transaction and store
 * @param {Services['kv']} kv - Shared storage
 * @returns {Pick<ReturnType<typeof createTermsService>, 'record' | 'attempts' |
 * 'defer' | 'versions'>} The receipt half of the terms service.
 */
const receiptsStore = ({ clock, tx, store }, kv) => ({
  /** Publish only after the receipt is durable, including settings and CLI reviews.
   * @param {Omit<Receipt, 'challengeId'> & {challengeId?:string}} receipt - Verified acceptance
   * @param {string} ref - Connection id
   * @param {number} [at] - When it was accepted, if that was on another node
   * @returns {Promise<void>} Settles once the receipt is committed.
   */
  record(receipt, ref, at = clock.now()) {
    return tx.run(async () => {
      const { kind } = receipt;
      const row = await store.get(
        'SELECT value, updated_at FROM kv WHERE namespace = ? AND key = ?',
        [requested, `${kind}:${ref}`]
      );
      const waiting = fromJson(row?.value, null);
      await kv.set(receiptsNamespace, `${kind}:${ref}`, {
        ...receipt,
        ...(waiting?.used &&
          waiting.version === receipt.version && {
            heldAt: Number(row?.updated_at),
          }),
        at,
      });
      await kv.delete(requested, `${kind}:${ref}`);
      tx.append('integration.terms', null, { kind });
    });
  },
  /** Only first-use requests for the current version belong in the inbox.
   * @returns {Promise<Set<string>>} Receipt keys still waiting for the owner. */
  async attempts() {
    const rows = await store.all(
      'SELECT key,value FROM kv WHERE namespace = ?',
      [requested]
    );
    return new Set(
      rows
        .filter(row => {
          const attempt = fromJson(row.value, null);
          return (
            attempt?.used &&
            attempt.version === TERMS[row.key.split(':')[0]]?.version
          );
        })
        .map(row => row.key)
    );
  },
  /** Keep superseded receipts pending across service restarts and updates. */
  async defer() {
    const versions = await receiptVersions(store);
    await deferReviews(store, versions);
  },
  /** Read the versions together so a bell poll costs one query for all receipts.
   * @returns {Promise<Map<string, string>>} Accepted version by receipt key. */
  async versions() {
    return receiptVersions(store);
  },
});

/** Share challenges across daemon replicas and commit each review with its audit.
 * @param {ServiceDeps} deps - Store dependencies
 * @param {Pick<Services,'kv'|'audit'>} services - Shared storage
 * @returns {{ issue(binding: Binding): Promise<{ challengeId: string, kind:
 * string, termsVersion: string, expiresAt: number }>, consume(session: string,
 * receipts: Receipt[]): Promise<void>, record(receipt: Omit<Receipt,
 * 'challengeId'> & {challengeId?: string}, ref: string, at?: number):
 * Promise<void>, attempts(): Promise<Set<string>>, defer(): Promise<void>,
 * versions(): Promise<Map<string, string>> }} Challenges and receipts together.
 */
export const createTermsService = ({ clock, tx, store }, { kv, audit }) => ({
  ...receiptsStore({ clock, tx, store }, kv),
  /** @param {Binding} binding - Policy and authenticated session
   * @returns {Promise<{ challengeId: string, kind: string, termsVersion:
   * string, expiresAt: number }>} The challenge to send back with the
   * acceptance. */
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
   * @returns {Promise<void>} Settles once every receipt and its audit entry are
   * saved.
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

/** @param {Services} services - Store
 * @param {{kind:string,ref:string}} item - Integration
 * @param {boolean} admin - Whether the caller can open People
 * @returns {Promise<{ person: string, personId?: string, at: number, version:
 * string, kind: string } | null>} Who accepted the current version and when, if
 * anyone.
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
 * The tokens entered on single projects, each named with its project.
 *
 * @param {Services} services - Accounts and projects
 * @returns {Promise<{ id: string, hostType: string, label: string }[]>} Them
 */
const projectTokens = async services => {
  const accounts = await services.git.listProjectAccounts();
  if (!accounts.length) {
    return [];
  }
  const projects = await services.projects.list();
  const names = new Map(projects.map(project => [project.id, project.name]));

  return accounts.map(({ id, hostType, label, projectId = '' }) => ({
    id,
    hostType,
    label: `${label} of ${names.get(projectId) ?? projectId}`,
  }));
};

/**
 * Project only the review targets, without loading test results or resolving
 * project dependencies on every bell poll. A CI pool also has a runner card.
 * @param {Services} services - Current connections
 * @returns {Promise<{ group: string, kind: string, ref: string, name: string
 * }[]>} Every connection that can need a review.
 */
const reviewTargets = async services => {
  const [accounts, git, own, remotes, pools, settings] = await Promise.all([
    services.accounts.list(),
    services.git.listAccounts(),
    projectTokens(services),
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
    ...[...git, ...own].map(a => ({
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
 * @returns {Promise<boolean>} True when this person accepted since the decision
 * was made.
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

/** @param {Services} services - Current connections and shared receipts
 * @returns {Promise<{ id: string, kind: string, name: string, version: string
 * }[]>} Attempted connections and software still unaccepted. */
export const pendingReviews = async services => {
  const attempts = await services.terms.attempts();
  if (!attempts.size) {
    return [];
  }
  const targets = await reviewTargets(services);
  const versions = await services.terms.versions();
  const pending = [];
  for (const target of targets) {
    const { group, kind, ref, name } = target;
    if (!Object.hasOwn(TERMS, kind)) {
      continue;
    }
    const key = `${kind}:${ref}`;
    if (attempts.has(key) && versions.get(key) !== TERMS[kind].version) {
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
      (acknowledged ||
        INSTALLABLE_AGENTS.includes(kind) ||
        localRuntime(kind)) &&
      acknowledged !== TERMS[kind].version &&
      attempts.has(`${kind}:install`)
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
