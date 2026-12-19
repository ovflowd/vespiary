import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { TERMS, settingsConnections } from '#web/lib/terms.mjs';

import { fromJson } from './utils.mjs';

/** @import { ServiceDeps, Services } from './types.d.ts' */

export const TERMS_WAIT = 'waiting for terms acknowledgement';

const namespace = 'integration.challenges';
const receiptsNamespace = 'integration.terms';
const lifetime = 10 * 60_000;

/** @typedef {{kind:string,version:string,session:string}} Binding */
/** @typedef {{challengeId:string,via:string,person:string,personId:string|null,termsAccepted:true,kind:string,version:string}} Receipt */

/**
 * Determine which configured providers can run without reserving credentials.
 * @param {ServiceDeps['store']} store - Account records
 * @param {Services['settings']} settings - Configured local runtimes
 */
const providerPolicy = (store, settings) => ({
  /** Snapshot enabled integrations once for a scheduling pass or job page. */
  async providerReviews() {
    const accounts = await store.all(
      'SELECT id, provider FROM accounts WHERE enabled = 1'
    );
    const [providers, orchestrator, swarm] = await Promise.all([
      settings.get('providers'),
      settings.get('orchestrator'),
      settings.get('swarm'),
    ]);
    const versions = await receiptVersions(store);
    /** @type {Set<string>} */
    const pending = new Set();
    const ready = new Set();
    /** @type {Set<string>} */
    const blocked = new Set();
    for (const { id, provider } of accounts) {
      if (versions.get(`${provider}:${id}`) === TERMS[provider]?.version) {
        ready.add(provider);
      } else {
        pending.add(id);
        blocked.add(provider);
      }
    }
    for (const provider of ready) {
      blocked.delete(provider);
    }
    for (const { kind, ref } of settingsConnections({
      providers,
      orchestrator,
      swarm,
    })) {
      if (
        (kind === 'ollama' || kind === 'mlx') &&
        versions.get(`${kind}:${ref}`) !== TERMS[kind].version
      ) {
        blocked.add(kind);
      }
    }
    return {
      pending,
      blocked,
      /** @param {string} provider - Agent kind
       * @param {string|null} [id] - Pinned account
       */
      waits: (provider, id) =>
        blocked.has(provider) || Boolean(id && pending.has(id)),
    };
  },

  /** @param {string} provider - Agent kind
   * @param {string|null} [id] - Pinned account
   */
  async requireProvider(provider, id) {
    const reviews = await this.providerReviews();
    if (reviews.waits(provider, id)) {
      throw conflict(`${provider} is ${TERMS_WAIT}`);
    }
    return reviews.pending;
  },
});

/** @param {ServiceDeps['store']} store - Receipt storage */
const receiptVersions = async store => {
  const rows = await store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [receiptsNamespace]
  );
  return new Map(
    rows.map(row => [String(row.key), fromJson(row.value, null)?.version])
  );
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
  versions: () => receiptVersions(store),
});

/** Share challenges across daemon replicas and commit each review with its audit.
 * @param {ServiceDeps} deps - Store dependencies
 * @param {Pick<Services,'kv'|'audit'|'settings'>} services - Shared storage
 */
export const createTermsService = (
  { clock, tx, store },
  { kv, audit, settings }
) => ({
  ...receiptsStore({ clock, tx, store }, kv),
  ...providerPolicy(store, settings),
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
 */
export const currentReceipt = async (services, item) => {
  const receipt = await services.kv.get(
    receiptsNamespace,
    `${item.kind}:${item.ref}`
  );
  return receipt && receipt.version === TERMS[item.kind]?.version
    ? {
        person: receipt.person,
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
  return pending;
};

/**
 * Derive the reason on read so accepting terms clears it without rewriting jobs.
 * @param {Pick<Services, 'terms'>} deps - Receipt store
 * @param {import('./models.d.ts').Job[]} jobs - Current job page
 */
export const explainTermsWait = async ({ terms }, jobs) => {
  const queued = jobs.filter(job => job.state === 'queued');
  if (queued.length) {
    const reviews = await terms.providerReviews();
    for (const job of queued) {
      if (reviews.waits(job.provider, job.accountId)) {
        job.waitReason = TERMS_WAIT;
      }
    }
  }
};

/**
 * Require a current review before opening an account's sign-in or enabling it.
 * @param {Services} services - Daemon
 * @param {string} id - Account being used
 */
export const reviewedAccount = async (services, id) => {
  const account = await services.accounts.get(id);
  const receipt = await currentReceipt(services, {
    kind: account.provider,
    ref: id,
  });
  if (!receipt) {
    throw conflict(
      `Terms review needed. Run vespiary integrations accept agent:${id}`
    );
  }
  return account;
};
