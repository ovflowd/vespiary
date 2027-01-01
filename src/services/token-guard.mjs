import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { isIP } from 'node:net';

import { addressKey } from '#api/auth/login-failures.mjs';
import { IPV4_MAPPED_PREFIX } from '#core/constants.mjs';
import { forbidden } from '#core/errors.mjs';

import {
  GUARD_BURST,
  GUARD_BURST_HOLD_MS,
  GUARD_BURST_WINDOW_MS,
  OWN_TOKEN_ROLES,
  TOKEN_ADDRESS_MAX,
  TOKEN_CLIENT_MAX,
} from './token-guard-constants.mjs';
import {
  allowAddress,
  forgetTrust,
  listHolds,
  noteSignIn,
  pruneHolds,
  reportsUntil,
} from './token-holds.mjs';
import { countOne, judge, written } from './token-rules.mjs';
import { addSource, flush } from './token-saving.mjs';
import { pruneUse, subjectOf, usedFrom } from './token-sources.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */
/**
 * @import {
 *   ActivityCount,
 *   GuardAction,
 *   GuardState,
 *   TokenGuardService,
 *   TokenVisit,
 * } from './token-models.d.ts'
 */

/** How many names of clients are kept cleaned, so each is cleaned once. */
const CLIENTS_KEPT = 200;

/**
 * A machine takes a new IPv6 address of its network about every day, so such an
 * address counts by its /64. An untrusted proxy's stays whole: the list of
 * tokens names it as the one to trust.
 *
 * @param {string | undefined} address - The caller's address, as the proxy
 * settings give it
 * @param {boolean} [relayed] - Whether forwarding headers came with it
 * @returns {string} It as kept, IPv4 without its IPv6 prefix
 */
const addressOf = (address, relayed) => {
  const plain = address?.startsWith(IPV4_MAPPED_PREFIX)
    ? address.slice(IPV4_MAPPED_PREFIX.length)
    : (address ?? '');

  // Behind a trusted proxy, or on a machine's own entrance, it may be a name.
  if (!isIP(plain)) {
    return written(plain, TOKEN_ADDRESS_MAX);
  }

  return relayed || plain === '::1' ? plain : addressKey(plain.toLowerCase());
};

/**
 * @param {GuardState} state - Holds the names cleaned before
 * @param {string | undefined} sent - The client's name, its user agent
 * @returns {string} It as kept
 */
const clientName = ({ clients }, sent = '') => {
  const known = clients.get(sent);

  if (known !== undefined) {
    return known;
  }

  const name = written(sent, TOKEN_CLIENT_MAX);

  clients.set(sent, name);

  if (clients.size > CLIENTS_KEPT) {
    clients.delete(/** @type {string} */ (clients.keys().next().value));
  }

  return name;
};

/**
 * Notes a sensitive or refused request, and holds the token once it had too
 * many of them in a short time.
 *
 * @param {GuardState} state - The latest of them
 * @param {string} subject - The token
 * @param {number} at - When it ended
 * @returns {void}
 */
const strain = ({ strain: latest, bursts }, subject, at) => {
  const times = [...(latest.get(subject) ?? []), at]
    .filter(time => at - time < GUARD_BURST_WINDOW_MS)
    .slice(-GUARD_BURST);

  latest.set(subject, times);

  if (times.length >= GUARD_BURST) {
    bursts.set(subject, {
      since: /** @type {number} */ (times[0]),
      until: at + GUARD_BURST_HOLD_MS,
    });
  }
};

/**
 * A request of a token began: notes where it came from.
 *
 * @param {ServiceDeps} deps - The clock
 * @param {GuardState} state - What waits
 * @param {Auth} auth - The token's caller
 * @param {{ address?: string, client?: string, relayed?: boolean,
 * kind: 'read' | 'change' }} from - Where from, and what its method does
 * @returns {TokenVisit} The request, for its end
 */
const arrive = ({ clock }, state, auth, from) => {
  const at = clock.now();
  const label = auth.actor.replace(/^token:/, '');
  const personId = auth.personId ?? undefined;
  const visit = {
    subject: subjectOf(auth),
    tokenId: String(auth.tokenId),
    actor: auth.actor,
    label,
    personId,
    address: addressOf(from.address, from.relayed),
    client: clientName(state, from.client),
    kind: from.kind,
    /** @type {Set<string>} */
    lines: new Set(),
    /** @type {Set<string>} */
    passed: new Set(),
    refused: false,
    wouldHold: false,
    left: false,
  };

  addSource(state, {
    subject: visit.subject,
    address: visit.address,
    client: visit.client,
    relayed: Boolean(from.relayed),
    firstSeen: at,
    lastSeen: at,
    count: 1,
    ...(!OWN_TOKEN_ROLES.includes(auth.role) && {
      news: { label, personId },
    }),
  });

  return visit;
};

/**
 * A request of a token ended: counts it by what it was.
 *
 * @param {ServiceDeps} deps - The clock
 * @param {GuardState} state - What waits
 * @param {TokenVisit} visit - The request
 * @param {number} status - The status it was answered with
 * @returns {void}
 */
const leave = ({ clock }, state, visit, status) => {
  if (visit.left) {
    return;
  }

  visit.left = true;

  const at = clock.now();
  const refused = visit.refused || status === 401 || status === 403;
  const done = visit.lines.size > 0 ? 'sensitive' : visit.kind;
  const kind = refused ? 'refused' : done;

  countOne(state, visit.subject, kind, at);

  if (kind === 'refused' || kind === 'sensitive') {
    strain(state, visit.subject, at);
  }
};

/**
 * What the guard keeps in memory, and the one way it is saved: one save at a
 * time, so one who asks for it waits for what is under way.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and log
 * @returns {{ state: GuardState, save: () => Promise<void> }} The state and
 * the save
 */
const createState = deps => {
  /** @type {GuardState} */
  const state = {
    sources: new Map(),
    activity: new Map(),
    reports: [],
    reported: new Map(),
    strain: new Map(),
    bursts: new Map(),
    holds: new Map(),
    clients: new Map(),
    saving: Promise.resolve(),
    /** @returns {Promise<void>} */
    async flushNow() {
      try {
        await save();
      } catch (error) {
        deps.log.warn({ err: error }, 'the token guard could not save');
      }
    },
  };
  // Outside every request and transaction, whoever asks for the save.
  const outside = AsyncResource.bind(() => flush(deps, state));

  /** @returns {Promise<void>} */
  const save = () => {
    const before = state.saving;
    const next = (async () => {
      await before;
      await outside();
    })();

    state.saving = Promise.allSettled([next]);

    return next;
  };

  return { state, save };
};

/**
 * Watches the use of API tokens: where each one is used from and what it does,
 * kept in memory and saved in batches, and the rules of the first layer, which
 * refuse a sensitive action they hold. This is not a boundary: whoever holds a
 * token still may do what the rules let through.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and log
 * @returns {TokenGuardService} The guard
 */
export const createTokenGuardService = deps => {
  const { state, save } = createState(deps);
  /** @type {AsyncLocalStorage<TokenVisit>} */
  const visits = new AsyncLocalStorage();

  return {
    /**
     * @param {Auth} auth - The token's caller
     * @param {Parameters<typeof arrive>[3]} from - Where from
     * @returns {TokenVisit} The request
     */
    arrive: (auth, from) => arrive(deps, state, auth, from),

    /**
     * Runs the rest of a request as that visit.
     *
     * @param {TokenVisit} visit - The request
     * @param {() => void} next - The rest of it
     * @returns {void}
     */
    within: (visit, next) => visits.run(visit, next),

    /**
     * @param {TokenVisit} visit - The request
     * @param {number} status - The status it was answered with
     * @returns {void}
     */
    leave: (visit, status) => leave(deps, state, visit, status),

    /**
     * Says what the request under way turned out to be, where its method and
     * status cannot: every MCP call is a POST answered with 200.
     *
     * @param {'change' | 'refused'} kind - What it was
     * @returns {void}
     */
    mark(kind) {
      const visit = visits.getStore();

      if (!visit) {
        return;
      }

      if (kind === 'refused') {
        visit.refused = true;
      } else {
        visit.kind = kind;
      }
    },

    /**
     * Runs the rules on a sensitive action a token is about to take, before
     * anything of it happened. What it cannot judge it does not let through.
     *
     * @param {Auth} auth - The caller
     * @param {GuardAction} action - The action
     * @returns {Promise<void>}
     * @throws {VespiaryError} `E_FORBIDDEN` for a
     * held action
     */
    async sensitive(auth, action) {
      if (auth.via !== 'token') {
        return;
      }

      const visit = visits.getStore();

      if (!visit) {
        throw forbidden(
          'Held by the guard: it cannot tell where this request comes from'
        );
      }

      visit.lines.add(action.line);

      const key = `${action.line}\n${Boolean(action.weakensGuard)}`;

      if (visit.passed.has(key)) {
        return;
      }

      await judge(deps, state, visit, action);
      // A route's own check with the exact action comes later, and asks again.
      if (!action.precise) {
        visit.passed.add(key);
      }
    },

    /**
     * @param {Parameters<typeof allowAddress>[1]} given - The token, the
     * address and who allows it
     * @returns {Promise<void>}
     */
    async allow(given) {
      // A hold that waits to be saved must not come back after this.
      await save();
      await allowAddress(deps, given);
    },

    /**
     * @param {string} scope - An MCP client's
     * @param {string | null | undefined} personId - Who approved it
     * @returns {Promise<void>}
     */
    signedIn: (scope, personId) =>
      noteSignIn(deps, subjectOf({ principal: scope, personId })),

    /**
     * @param {string} scope - An MCP client's
     * @param {string | null | undefined} personId - Who had approved it
     * @returns {Promise<void>}
     */
    signedOut: (scope, personId) =>
      forgetTrust(deps, subjectOf({ principal: scope, personId })),

    /** @returns {Promise<number | null>} Until when addresses are reported */
    reportsUntil: () => reportsUntil(deps),

    /** @returns {Promise<void>} */
    flush: save,

    /** @returns {ReturnType<typeof usedFrom>} By token id or scope */
    async usedFrom() {
      const held = await listHolds(deps);

      return usedFrom(deps, held);
    },

    /** @returns {Promise<void>} */
    async prune() {
      await pruneUse(deps);
      await pruneHolds(deps);
    },
  };
};
