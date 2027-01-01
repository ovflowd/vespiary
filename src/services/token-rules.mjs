/**
 * The rules of the token guard's first layer: which of them hold a sensitive
 * action, what is noted of it and how it is refused.
 */

import { HOUR_MS } from '#core/constants.mjs';
import { forbidden } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';

import {
  GUARD_REPORT_EVERY_MS,
  GUARD_REPORTS_MAX,
  KNOWN_ADDRESS_MS,
  NEW_TOKEN_MS,
  TOKEN_TRIED_MAX,
} from './token-guard-constants.mjs';
import { refusal, reportsUntil } from './token-holds.mjs';
import { addressRecord } from './token-sources.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */
/**
 * @import {
 *   ActivityCount,
 *   GuardAction,
 *   GuardReport,
 *   GuardRule,
 *   GuardState,
 *   TokenVisit,
 * } from './token-models.d.ts'
 */

/** What a reader would not see, or would see in another order. */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}]/gu;

/** The most reports that wait to be saved, also while saving fails. */
export const REPORTS_WAITING = 1000;

/**
 * The rules of the first layer: which of them hold a sensitive action. An
 * address is known once a person allowed it, or it carried the token's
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

  const early = line === 'backups' || line === 'commands';

  if (early && !allowed && at - born < NEW_TOKEN_MS) {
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
export const written = (value, max) => {
  const line = collapseWhitespace(String(value ?? '').replaceAll(HIDDEN, ' '));

  return truncate(scrubText(line, Infinity), max);
};

/**
 * @param {GuardState} state - What waits
 * @param {ActivityCount} next - Requests of one kind in one hour
 * @returns {void}
 */
export const addActivity = ({ activity }, next) => {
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
export const countOne = (state, subject, kind, at) =>
  addActivity(state, {
    subject,
    hour: Math.floor(at / HOUR_MS) * HOUR_MS,
    kind,
    count: 1,
  });

/**
 * @param {Map<string, number>} recent - When each thing was reported
 * @param {number} now - The time
 * @returns {void}
 */
export const dropOld = (recent, now) => {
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
 * @returns {boolean} Whether it was not reported lately
 */
const report = ({ log }, { reported, reports }, next) => {
  const recent = reported.get(next.subject) ?? new Map();
  const key = `${next.rule}\n${next.line}\n${next.address}\n${next.held}`;

  dropOld(recent, next.at);

  if (
    recent.has(key) ||
    recent.size >= GUARD_REPORTS_MAX ||
    reports.length >= REPORTS_WAITING
  ) {
    return false;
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
    next.held
      ? 'the token guard held an action'
      : 'the token guard would have held an action: it only reported it'
  );

  return true;
};

/**
 * @param {ServiceDeps} deps - The store and clock
 * @param {GuardState} state - The bursts
 * @param {TokenVisit} visit - The request
 * @param {GuardAction} action - The action
 * @returns {Promise<GuardRule[]>} The rules against it
 */
const against = async (deps, state, visit, { line, weakensGuard }) => {
  const known = await addressRecord(deps, visit);
  const at = deps.clock.now();
  const burst = state.bursts.get(visit.subject);

  return rulesFor({
    line,
    weakensGuard,
    at,
    born: known.born ?? at,
    firstSeen: known.firstSeen ?? at,
    allowed: known.allowed,
    // Allowing the address ends the hold of a burst that began before.
    held: Boolean(
      burst && burst.until > at && !((known.allowedAt ?? 0) >= burst.since)
    ),
  });
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {GuardRule[]} rules - The rules against an action
 * @param {number} at - The time
 * @returns {Promise<boolean>} Whether an unknown address is only reported:
 * read only where that rule is among them
 */
const isLearning = async (deps, rules, at) => {
  if (!rules.includes('new-address')) {
    return false;
  }

  const until = await reportsUntil(deps);

  return until !== null && until > at;
};

/**
 * @param {ServiceDeps} deps - The log
 * @param {GuardState} state - What waits
 * @param {TokenVisit} visit - The request
 * @param {{ rules: GuardRule[], holding: GuardRule[], line: string,
 * at: number }} found - The rules against it, which of them hold, and when
 * @returns {boolean} Whether anything was not reported lately
 */
const reportAll = (deps, state, visit, { rules, holding, line, at }) => {
  const { subject, tokenId, actor, address, client } = visit;
  let news = false;

  for (const rule of rules) {
    const held = holding.includes(rule);
    const noted = report(deps, state, {
      subject,
      tokenId,
      actor,
      address,
      client,
      rule,
      line,
      at,
      held,
    });

    news ||= noted;
  }

  return news;
};

/**
 * Keeps what was refused until it is saved, the latest of each kind.
 *
 * @param {GuardState} state - What waits
 * @param {TokenVisit} visit - The request
 * @param {{ line: string, rules: GuardRule[], tried: string, at: number }}
 * refused - What of it, and why
 * @returns {void}
 */
const keepHold = ({ holds }, visit, refused) => {
  const { subject, label, personId, address, client } = visit;
  const key = `${subject}\n${address}\n${refused.line}`;

  if (holds.size < REPORTS_WAITING || holds.has(key)) {
    holds.set(key, {
      subject,
      label,
      personId,
      address,
      client,
      ...refused,
    });
  }
};

/**
 * Notes each rule against an action, and refuses it where one holds.
 *
 * @param {ServiceDeps} deps - The store, clock and log
 * @param {GuardState} state - What waits
 * @param {TokenVisit} visit - The request
 * @param {GuardAction} action - The action
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` for a held
 * action
 */
export const judge = async (deps, state, visit, action) => {
  let tried = action;
  let rules = await against(deps, state, visit, tried);

  if (rules.length > 0 && action.precise) {
    const exact = await action.precise();

    if (!exact) {
      return;
    }

    tried = exact;
    rules = await against(deps, state, visit, tried);
  }

  if (rules.length === 0) {
    return;
  }

  const at = deps.clock.now();
  const learning = await isLearning(deps, rules, at);
  const holding = learning
    ? rules.filter(rule => rule !== 'new-address')
    : rules;
  const { subject, address } = visit;
  const line = tried.line;
  const news = reportAll(deps, state, visit, { rules, holding, line, at });

  if (holding.length === 0) {
    if (!visit.wouldHold) {
      visit.wouldHold = true;
      countOne(state, subject, 'would-hold', at);
    }

    return;
  }

  keepHold(state, visit, {
    line,
    rules: holding,
    tried: written(tried.sentence, TOKEN_TRIED_MAX),
    at,
  });

  // The first of its kind is saved and told at once, the rest with the next
  // batch. Not awaited: the refusal may roll back a transaction under way,
  // which this must not be part of.
  if (news) {
    void state.flushNow();
  }

  throw forbidden(refusal(holding, address));
};
