import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';

import { HOUR_MS, IPV4_MAPPED_PREFIX } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';

import { record } from './audit.mjs';
import {
  GUARD_BURST,
  GUARD_BURST_HOLD_MS,
  GUARD_BURST_WINDOW_MS,
  GUARD_REPORT_EVERY_MS,
  GUARD_REPORTS_MAX,
  KNOWN_ADDRESS_MS,
  NEW_TOKEN_MS,
  TOKEN_ADDRESS_MAX,
  TOKEN_CLIENT_MAX,
  TOKEN_SOURCES_MAX,
} from './token-guard-constants.mjs';
import {
  addressRecord,
  pruneUse,
  saveSeen,
  subjectOf,
  usedFrom,
} from './token-sources.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */
/**
 * @import {
 *   ActivityCount,
 *   GuardReport,
 *   GuardRule,
 *   SourceSeen,
 *   TokenGuardService,
 *   TokenVisit,
 * } from './token-models.d.ts'
 */

/** What a reader would not see, or would see in another order. */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}]/gu;

/** How many names of clients are kept cleaned, so each is cleaned once. */
const CLIENTS_KEPT = 200;

/** The most reports that wait to be saved, also while saving fails. */
const REPORTS_WAITING = 1000;

/**
 * @typedef {object} GuardState
 * @property {Map<string, Map<string, SourceSeen>>} sources - Not yet saved, by
 * subject and address
 * @property {Map<string, ActivityCount>} activity - Not yet saved
 * @property {GuardReport[]} reports - Not yet saved
 * @property {Map<string, Map<string, number>>} reported - Of each subject, what
 * was reported lately and when
 * @property {Map<string, number[]>} strain - When a subject's latest sensitive
 * and refused requests ended
 * @property {Map<string, number>} held - Until when a subject is held
 * @property {Map<string, string>} clients - Cleaned names, by what was sent
 */

/**
 * The rules of the first layer: which of them would hold a sensitive action.
 * An address is known once a person allowed it, or it carried the token's
 * requests long enough ago: one read does not make it so.
 *
 * @param {object} action - What is tried
 * @param {string} action.line - Its line on the list of sensitive actions
 * @param {boolean} [action.weakensGuard] - Whether it turns a guard off
 * @param {number} action.at - When
 * @param {number} action.born - Since when the token is there
 * @param {number} action.firstSeen - When the address first carried it
 * @param {boolean} action.allowed - Whether a person allowed the address
 * @param {boolean} action.held - Whether the token had too many lately
 * @returns {GuardRule[]} The rules, none for one that would pass
 */
export const rulesFor = ({
  line,
  weakensGuard,
  at,
  born,
  firstSeen,
  allowed,
  held,
}) => {
  /** @type {GuardRule[]} */
  const rules = [];

  if (weakensGuard) {
    rules.push('guard');
  }

  if (!allowed && at - firstSeen < KNOWN_ADDRESS_MS) {
    rules.push('new-address');
  }

  if ((line === 'backups' || line === 'commands') && at - born < NEW_TOKEN_MS) {
    rules.push('new-token');
  }

  if (held) {
    rules.push('burst');
  }

  return rules;
};

/**
 * Text the caller wrote, as it is kept: masked whole, then cut.
 *
 * @param {unknown} value - What was sent
 * @param {number} max - The longest kept
 * @returns {string} One visible line
 */
const written = (value, max) => {
  const line = collapseWhitespace(String(value ?? '').replaceAll(HIDDEN, ' '));

  return truncate(scrubText(line, Infinity), max);
};

/**
 * @param {string | undefined} address - The caller's address, as the proxy
 * settings give it
 * @returns {string} It as kept, IPv4 without its IPv6 prefix
 */
const addressOf = address => {
  const plain = address?.startsWith(IPV4_MAPPED_PREFIX)
    ? address.slice(IPV4_MAPPED_PREFIX.length)
    : (address ?? '');

  // Behind a trusted proxy, or on a machine's own entrance, it may be a name.
  return isIP(plain) ? plain : written(plain, TOKEN_ADDRESS_MAX);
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
 * Adds what was seen of one address to what waits to be saved. A token keeps no
 * more waiting than it keeps saved, so many addresses fill no memory.
 *
 * @param {GuardState} state - What waits
 * @param {SourceSeen} next - What was seen
 * @returns {void}
 */
const addSource = ({ sources }, next) => {
  const addresses = sources.get(next.subject) ?? new Map();
  const old = addresses.get(next.address);
  const latest = old && old.lastSeen > next.lastSeen ? old : next;

  // Put last again, so the first is the one not seen the longest.
  addresses.delete(next.address);
  addresses.set(next.address, {
    ...latest,
    firstSeen: Math.min(old?.firstSeen ?? next.firstSeen, next.firstSeen),
    count: (old?.count ?? 0) + next.count,
  });

  if (addresses.size > TOKEN_SOURCES_MAX) {
    addresses.delete(/** @type {string} */ (addresses.keys().next().value));
  }

  sources.set(next.subject, addresses);
};

/**
 * @param {GuardState} state - What waits
 * @param {ActivityCount} next - Requests of one kind in one hour
 * @returns {void}
 */
const addActivity = ({ activity }, next) => {
  const key = `${next.subject}\n${next.hour}\n${next.kind}`;
  const count = (activity.get(key)?.count ?? 0) + next.count;

  activity.set(key, { ...next, count });
};

/**
 * @param {GuardState} state - What waits
 * @param {string} subject - The token
 * @param {ActivityCount['kind']} kind - What it did
 * @param {number} at - When
 * @returns {void}
 */
const countOne = (state, subject, kind, at) =>
  addActivity(state, {
    subject,
    hour: Math.floor(at / HOUR_MS) * HOUR_MS,
    kind,
    count: 1,
  });

/**
 * Notes a sensitive or refused request, and holds the token once it had too
 * many of them in a short time.
 *
 * @param {GuardState} state - The latest of them
 * @param {string} subject - The token
 * @param {number} at - When it ended
 * @returns {void}
 */
const strain = ({ strain: latest, held }, subject, at) => {
  const times = [...(latest.get(subject) ?? []), at]
    .filter(time => at - time < GUARD_BURST_WINDOW_MS)
    .slice(-GUARD_BURST);

  latest.set(subject, times);

  if (times.length >= GUARD_BURST) {
    held.set(subject, at + GUARD_BURST_HOLD_MS);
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
  const visit = {
    subject: subjectOf(auth),
    tokenId: String(auth.tokenId),
    actor: auth.actor,
    address: addressOf(from.address),
    client: clientName(state, from.client),
    kind: from.kind,
    /** @type {Set<string>} */
    lines: new Set(),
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
 * @param {Map<string, number>} recent - When each thing was reported
 * @param {number} now - The time
 * @returns {void}
 */
const dropOld = (recent, now) => {
  for (const [key, at] of recent) {
    if (now - at >= GUARD_REPORT_EVERY_MS) {
      recent.delete(key);
    }
  }
};

/**
 * Keeps one report of each rule, line and address in an hour, and few of one
 * token. By the address too: a harmless first one must not hide what another
 * address goes on to do.
 *
 * @param {ServiceDeps} deps - The log
 * @param {GuardState} state - What was reported lately
 * @param {GuardReport} next - The rule and what it would have held
 * @returns {void}
 */
const report = ({ log }, { reported, reports }, next) => {
  const recent = reported.get(next.subject) ?? new Map();
  const key = `${next.rule}\n${next.line}\n${next.address}`;

  dropOld(recent, next.at);

  if (
    recent.has(key) ||
    recent.size >= GUARD_REPORTS_MAX ||
    reports.length >= REPORTS_WAITING
  ) {
    return;
  }

  recent.set(key, next.at);
  reported.set(next.subject, recent);
  reports.push(next);
  log.warn(
    {
      token: next.tokenId,
      rule: next.rule,
      line: next.line,
      address: next.address,
    },
    'the token guard would have held an action: it only reports so far'
  );
};

/**
 * Runs the rules on a sensitive action and reports what they would hold. It
 * holds nothing.
 *
 * @param {ServiceDeps} deps - The store, clock and log
 * @param {GuardState} state - What waits
 * @param {TokenVisit} visit - The request
 * @param {{ line: string, weakensGuard?: boolean }} action - The action
 * @returns {Promise<void>}
 */
const judge = async (deps, state, visit, { line, weakensGuard }) => {
  const known = await addressRecord(deps, visit);
  const at = deps.clock.now();
  const rules = rulesFor({
    line,
    weakensGuard,
    at,
    born: known.born ?? at,
    firstSeen: known.firstSeen ?? at,
    allowed: known.allowed,
    held: (state.held.get(visit.subject) ?? 0) > at,
  });

  if (rules.length === 0) {
    return;
  }

  if (!visit.wouldHold) {
    visit.wouldHold = true;
    countOne(state, visit.subject, 'would-hold', at);
  }

  const { subject, tokenId, actor, address, client } = visit;

  for (const rule of rules) {
    report(deps, state, {
      subject,
      tokenId,
      actor,
      address,
      client,
      rule,
      line,
      at,
    });
  }
};

/**
 * Forgets what no rule or report looks at any more.
 *
 * @param {GuardState} state - What is kept in memory
 * @param {number} now - The time
 * @returns {void}
 */
const forget = ({ reported, strain: latest, held }, now) => {
  for (const [subject, recent] of reported) {
    dropOld(recent, now);

    if (recent.size === 0) {
      reported.delete(subject);
    }
  }

  for (const [subject, times] of latest) {
    if (now - (times.at(-1) ?? 0) >= GUARD_BURST_WINDOW_MS) {
      latest.delete(subject);
    }
  }

  for (const [subject, until] of held) {
    if (until <= now) {
      held.delete(subject);
    }
  }
};

/**
 * Saves what was seen since the last time, and what the rules reported, in one
 * transaction. What could not be saved waits for the next time.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {GuardState} state - What waits
 * @returns {Promise<void>}
 */
const flush = async (deps, state) => {
  const sources = [...state.sources.values()].flatMap(map => [...map.values()]);
  const activity = [...state.activity.values()];
  const reports = state.reports.splice(0);

  state.sources.clear();
  state.activity.clear();
  forget(state, deps.clock.now());

  if (sources.length + activity.length + reports.length === 0) {
    return;
  }

  try {
    await deps.tx.run(async () => {
      await saveSeen(deps, { sources, activity });

      for (const { tokenId, actor, rule, line, address, client } of reports) {
        await record(deps, {
          actor: 'vespiary',
          via: 'daemon',
          action: 'token.guard',
          target: tokenId,
          tokenId,
          // Not under `token`, which the log masks.
          data: {
            label: actor.replace(/^token:/, ''),
            rule,
            line,
            address,
            client,
            held: false,
          },
        });
      }
    });
  } catch (error) {
    for (const source of sources) {
      addSource(state, source);
    }

    for (const count of activity) {
      addActivity(state, count);
    }

    // Those from before go first: what was noted first is what is kept.
    state.reports = [...reports, ...state.reports].slice(0, REPORTS_WAITING);

    throw error;
  }
};

/**
 * Watches the use of API tokens: where each one is used from and what it does,
 * kept in memory and saved in batches, and the rules of the first layer, which
 * only report what they would hold. This is not a boundary: whoever holds a
 * token still may do what it allows.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and log
 * @returns {TokenGuardService} The guard
 */
export const createTokenGuardService = deps => {
  /** @type {GuardState} */
  const state = {
    sources: new Map(),
    activity: new Map(),
    reports: [],
    reported: new Map(),
    strain: new Map(),
    held: new Map(),
    clients: new Map(),
  };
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
     * Runs the rules on a sensitive action a token is about to take. It never
     * throws: the guard must not change what a request does.
     *
     * @param {Auth} auth - The caller
     * @param {{ line: string, weakensGuard?: boolean }} action - The action
     * @returns {Promise<void>}
     */
    async sensitive(auth, action) {
      const visit = visits.getStore();

      if (!visit || auth.via !== 'token' || visit.lines.has(action.line)) {
        return;
      }

      visit.lines.add(action.line);

      try {
        await judge(deps, state, visit, action);
      } catch (error) {
        deps.log.warn({ err: error }, 'the token guard could not judge');
      }
    },

    /** @returns {Promise<void>} */
    flush: () => flush(deps, state),

    /** @returns {ReturnType<typeof usedFrom>} By token id or scope */
    usedFrom: () => usedFrom(deps),

    /** @returns {Promise<void>} */
    prune: () => pruneUse(deps),
  };
};
