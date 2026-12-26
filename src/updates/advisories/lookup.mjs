import { scrubText } from '#services/logs/redaction.mjs';

import {
  ADVISORY_BUDGET_MS,
  ADVISORY_MIN_INTERVAL_MS,
  ADVISORY_RETRY_MS,
  ADVISORY_TTL_MS,
  DETAIL_CONCURRENCY,
  MAX_DETAIL_MISSES,
  MAX_DETAILS,
} from './constants.mjs';
import { fetchNodeCoreIndex, nodeCoreAdvisories } from './node-core.mjs';
import { bareAdvisory, fetchVuln, queryBatch, toAdvisory } from './osv.mjs';
import { advisorySchema } from './schemas.mjs';
import { ranked } from './text.mjs';

/** @import { UpdateItem, UpdatesDeps } from '../types.d.ts' */
/**
 * @import {
 *   Advisory,
 *   AdvisoryCache,
 *   AdvisoryEntry,
 *   AdvisoryStatus,
 *   AdvisoryTarget,
 * } from './types.d.ts'
 * @import { OsvVuln } from './osv.mjs'
 */

/**
 * @typedef {object} LookupInput
 * @property {UpdatesDeps} deps - The fetcher
 * @property {AdvisoryTarget[]} targets - What to ask about
 * @property {AdvisoryCache} cache - What the node learned before
 * @property {number} now - The time
 * @property {boolean} force - Ask again even when the answers are fresh
 * (Check now), at most every few minutes
 * @property {() => number} [clock] - The time while it runs, for the budget
 * @property {string} [platform] - The host's `process.platform`, for Node.js
 * advisories of one platform
 */

/**
 * The message of a failure, short and on one line.
 *
 * @param {unknown} error - The failure
 * @returns {string} The message
 */
const reason = error =>
  scrubText(String(error instanceof Error ? error.message : error))
    .replaceAll(/\s+/g, ' ')
    .slice(0, 200);

/**
 * Whether a target needs asking again: never asked, its answer is old or
 * lacks details for a while, or Check now asked and it is not from the last
 * few minutes.
 *
 * @param {AdvisoryEntry | undefined} entry - What the node learned of it
 * @param {{ now: number, force: boolean }} when - The time and whether forced
 * @returns {boolean} True when it does
 */
const isDue = (entry, { now, force }) =>
  !entry ||
  now - entry.at >= (entry.partial ? ADVISORY_RETRY_MS : ADVISORY_TTL_MS) ||
  (force && now - entry.at >= ADVISORY_MIN_INTERVAL_MS);

/**
 * Whether a lookup that failed lately holds off another one: for a while
 * after a failure, and for a few minutes even when forced.
 *
 * @param {AdvisoryCache} cache - The cache
 * @param {{ now: number, force: boolean }} when - The time and whether forced
 * @returns {boolean} True while it waits
 */
const backingOff = (cache, { now, force }) =>
  cache.failedAt !== undefined &&
  now - cache.failedAt < (force ? ADVISORY_MIN_INTERVAL_MS : ADVISORY_RETRY_MS);

/**
 * Reads advisory details a few at a time until the list or the time runs
 * out.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {string[]} ids - The advisories
 * @param {{ deadline: number, clock: () => number }} budget - When to stop
 * @returns {Promise<Map<string, OsvVuln>>} The details read
 */
const readDetails = async (deps, ids, { deadline, clock }) => {
  const queue = ids.slice(0, MAX_DETAILS);
  /** @type {Map<string, OsvVuln>} */
  const found = new Map();

  /**
   * Reads the next detail until none is left.
   *
   * @returns {Promise<void>}
   */
  const worker = async () => {
    for (let id = queue.shift(); id && clock() < deadline; id = queue.shift()) {
      try {
        const vuln = await fetchVuln(deps, id);

        found.set(id, vuln);
      } catch {
        // Listed by its id only; the next lookup tries it again.
      }
    }
  };

  await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, worker));

  return found;
};

/**
 * What to list for an advisory whose details could not be read now: the
 * details read before, else its id alone, and how many reads of it failed
 * in a row.
 *
 * @param {string} id - The advisory
 * @param {AdvisoryEntry | undefined} previous - What was known of its target
 * @returns {{ advisory: Advisory, known: string | undefined, misses: number }}
 * The advisory, the `modified` of the details kept, and the failed reads
 */
const missedAdvisory = (id, previous) => {
  const kept = previous?.advisories.find(entry => entry.id === id);

  return {
    advisory: kept ?? bareAdvisory(id),
    known: kept ? previous?.modified[id] : undefined,
    misses: (previous?.misses?.[id] ?? 0) + 1,
  };
};

/**
 * One target's advisories from OSV's answer: the details read now, else
 * those read before, else the id alone. An advisory whose details failed to
 * be read marks the entry partial, so it is asked again sooner, until it has
 * failed a few times in a row.
 *
 * @param {{ id: string, modified: string }[]} answer - OSV's ids for it
 * @param {Map<string, OsvVuln>} details - The details read now
 * @param {{ target: AdvisoryTarget, previous: AdvisoryEntry | undefined, now: number }}
 * known - The target, what was known of it, and the time
 * @returns {AdvisoryEntry} The entry
 */
const osvEntry = (answer, details, { target, previous, now }) => {
  /** @type {Advisory[]} */
  const advisories = [];
  /** @type {Record<string, string>} */
  const modified = {};
  /** @type {Record<string, number>} */
  const misses = {};
  let missing = false;

  for (const { id, modified: changed } of answer) {
    const vuln = details.get(id);
    const kept = previous?.advisories.find(entry => entry.id === id);

    if (vuln || (kept && previous?.modified[id] === changed)) {
      advisories.push(
        vuln ? toAdvisory(vuln, target) : /** @type {Advisory} */ (kept)
      );
      modified[id] = changed;
      continue;
    }

    const missed = missedAdvisory(id, previous);

    advisories.push(missed.advisory);
    misses[id] = missed.misses;
    missing ||= missed.misses < MAX_DETAIL_MISSES;

    if (missed.known !== undefined) {
      modified[id] = missed.known;
    }
  }

  return {
    at: now,
    advisories: ranked(advisories),
    modified,
    ...(Object.keys(misses).length > 0 ? { misses } : {}),
    ...(missing ? { partial: true } : {}),
  };
};

/**
 * Looks the OSV targets up: one batch query, then the details of advisories
 * that are new or changed since the last lookup.
 *
 * @param {LookupInput & { deadline: number, clock: () => number }} input
 * - The lookup
 * @param {AdvisoryTarget[]} due - The OSV targets to ask about
 * @returns {Promise<{ entries: Record<string, AdvisoryEntry>, partial: boolean }>}
 * The new entries, and whether some details are missing
 */
const lookUpOsv = async (input, due) => {
  const { deps, cache, now } = input;
  const answers = await queryBatch(deps, due);
  /** @type {Set<string>} */
  const wanted = new Set();

  due.forEach((target, index) => {
    const previous = cache.entries[target.key];

    for (const { id, modified } of answers[index] ?? []) {
      if (!previous || previous.modified[id] !== modified) {
        wanted.add(id);
      }
    }
  });

  const details = await readDetails(deps, [...wanted], input);
  /** @type {Record<string, AdvisoryEntry>} */
  const entries = {};

  due.forEach((target, index) => {
    entries[target.key] = osvEntry(answers[index] ?? [], details, {
      target,
      previous: cache.entries[target.key],
      now,
    });
  });

  return {
    entries,
    partial: Object.values(entries).some(entry => entry.partial),
  };
};

/**
 * Looks the Node.js targets up in the core database, read once.
 *
 * @param {LookupInput} input - The lookup
 * @param {AdvisoryTarget[]} due - The Node.js targets to ask about
 * @returns {Promise<Record<string, AdvisoryEntry>>} The new entries
 */
const lookUpNode = async ({ deps, now, platform }, due) => {
  const index = await fetchNodeCoreIndex(deps);

  return Object.fromEntries(
    due.map(target => [
      target.key,
      {
        at: now,
        advisories: ranked(nodeCoreAdvisories(index, target.version, platform)),
        modified: {},
      },
    ])
  );
};

/**
 * Asks OSV and the Node.js database about the targets that are due, and
 * returns the cache with their answers. A source that fails keeps its last
 * answers and the error, and is not asked again for a while; the other's
 * answers are kept. Entries of components no longer installed are dropped.
 *
 * @param {LookupInput} input - The lookup
 * @returns {Promise<AdvisoryCache>} The new cache
 */
export const lookUpAdvisories = async input => {
  const { targets, cache, now, force } = input;
  const clock = input.clock ?? Date.now;
  const keys = new Set(targets.map(target => target.key));
  const entries = Object.fromEntries(
    Object.entries(cache.entries).filter(([key]) => keys.has(key))
  );
  const due = targets.filter(target =>
    isDue(entries[target.key], { now, force })
  );

  if (due.length === 0 || backingOff(cache, { now, force })) {
    return { ...cache, entries };
  }

  const budget = { ...input, clock, deadline: clock() + ADVISORY_BUDGET_MS };
  const errors = [];
  const osv = due.filter(target => target.source === 'osv');
  const node = due.filter(target => target.source === 'node');

  if (osv.length > 0) {
    try {
      const found = await lookUpOsv(budget, osv);

      Object.assign(entries, found.entries);

      if (found.partial) {
        errors.push('api.osv.dev: some advisory details could not be read');
      }
    } catch (error) {
      errors.push(`api.osv.dev: ${reason(error)}`);
    }
  }

  if (node.length > 0) {
    try {
      const found = await lookUpNode(budget, node);

      Object.assign(entries, found);
    } catch (error) {
      errors.push(`Node.js security database: ${reason(error)}`);
    }
  }

  return {
    entries,
    lookedUpAt: now,
    ...(errors.length > 0 ? { failedAt: now } : {}),
    error: errors.length > 0 ? errors.join('; ') : null,
  };
};

/**
 * An advisory as a report may carry it: as is when it is valid, else by its
 * id alone, else not at all, so one malformed record never gets a node's
 * report refused.
 *
 * @param {Advisory} advisory - The advisory
 * @returns {Advisory | null} The advisory, or null
 */
const reportable = advisory => {
  if (advisorySchema.safeParse(advisory).success) {
    return advisory;
  }

  const bare = bareAdvisory(String(advisory.id));

  return advisorySchema.safeParse(bare).success ? bare : null;
};

/**
 * The components with the advisories of their installed versions, where
 * they were looked up, and how the lookup went.
 *
 * @param {UpdateItem[]} items - The components
 * @param {AdvisoryTarget[]} targets - What was asked about
 * @param {AdvisoryCache} cache - The answers
 * @returns {{ items: UpdateItem[], status: AdvisoryStatus }} The components
 * and the status
 */
export const withAdvisories = (items, targets, cache) => {
  /** @type {number[]} */
  const used = [];
  const annotated = items.map(item => {
    const found = targets.find(entry => entry.itemId === item.id);
    const entry = found ? cache.entries[found.key] : undefined;

    if (!entry) {
      return item;
    }

    used.push(entry.at);

    return {
      ...item,
      advisories: entry.advisories
        .map(reportable)
        .filter(advisory => advisory !== null),
    };
  });

  return {
    items: annotated,
    status: {
      enabled: true,
      checkedAt: used.length > 0 ? Math.min(...used) : null,
      error: cache.error ?? null,
    },
  };
};
