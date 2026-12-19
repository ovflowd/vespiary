import { planBatch, workKeys } from './batch.mjs';
import { JOB_NUDGE_CAP } from './constants.mjs';

/** @import { Snapshot, State } from './classifier.mjs' */
/** @import { GuardState, GuardSettings, PendingWork } from './types.d.ts' */

/** @typedef {'wake'|'resend'|'restart'|'continue'|'failover'|'alert'} Remedy */
/** @typedef {{at:number,state:State,hash:string,stuck:string|null}} Sample */
/** @typedef {{action:Remedy|'notify-cap',at:number,before:string,after:string,outcome:string}} Action */

/**
 * @typedef {object} Memory
 * @property {string[]} blocked - Accounts already blocked in this episode
 * @property {string[]} captures - Last three masked excerpts for the owner
 * @property {Sample[]} history - Last checks
 * @property {number} since - Current episode
 * @property {number} count - Consecutive readings
 * @property {boolean} paused - Cap reached
 * @property {boolean} alerted - Reported this episode
 * @property {boolean} resent - Already tried the stuck line
 * @property {Record<string,number[]>} attempts - Rolling hour by remedy
 * @property {Record<string,number>} waiting - First observation per pending item
 * @property {Record<string,number>} wakes - First receipt per pending item
 * @property {Action|null} lastAction - Last attempt
 */

/** @returns {Memory} New watchdog history, independent of guard resets. */
export const emptyMemory = () => ({
  history: [],
  captures: [],
  blocked: [],
  since: 0,
  count: 0,
  paused: false,
  alerted: false,
  resent: false,
  attempts: {},
  waiting: {},
  wakes: {},
  lastAction: null,
});

const MINUTE = 60_000;
const LIMIT = 3;

/**
 * @param {Memory} memory - Working copy
 * @param {GuardState} guard - Only confirmed batches have receipts
 * @param {PendingWork} pending - Live work
 * @param {number} now - Current time
 */
const track = (memory, guard, pending, now) => {
  const keys = workKeys(pending);
  // A guard may stop reminding about a capped job. Its delivered wake
  // still needs an answer until the job is acknowledged or a new session starts.
  if (guard.lastRestartAt > 0) {
    for (const [key, at] of Object.entries(memory.wakes)) {
      if (at < guard.lastRestartAt) {
        delete memory.wakes[key];
      }
    }
  }
  memory.waiting = Object.fromEntries(
    keys.map(key => [
      key,
      memory.waiting[key] ?? guard.waitingSince[key] ?? now,
    ])
  );
  memory.wakes = Object.fromEntries(
    keys
      .filter(
        key =>
          guard.deliveredAt[key] !== undefined ||
          (memory.wakes[key] !== undefined && guard.lastNudgeAt > 0)
      )
      .map(key => [key, memory.wakes[key] ?? guard.deliveredAt[key]])
  );
  return {
    since: Math.min(...Object.values(memory.waiting)),
    delivered: Math.min(...Object.values(memory.wakes)),
  };
};

/**
 * @param {Memory} memory - Working copy
 * @param {Sample} sample - Latest classification
 * @param {boolean} retry - Explicit owner override
 */
const observe = (memory, sample, retry) => {
  const last = memory.history.at(-1);
  const changed = last?.state !== sample.state || last.stuck !== sample.stuck;
  if (changed || retry) {
    memory.paused = false;
    memory.resent = false;
    memory.alerted = false;
  }
  if (changed) {
    memory.since = sample.at;
    memory.count = 0;
  }
  if (retry || !['login/setup', 'usage-limit'].includes(sample.state)) {
    memory.blocked = [];
  }
  if (retry) {
    memory.attempts = {};
  }
  memory.count++;
  memory.history = [...memory.history.slice(-19), sample];
};

/**
 * @param {Memory} memory - Current episode
 * @param {Snapshot} pane - Live terminal
 * @param {{sample:Sample,due:boolean,attempted:boolean}} options - Health verdict and delivery evidence
 * @returns {Remedy|null} First applicable remedy
 */
const choose = (memory, pane, { sample, due, attempted }) => {
  const age = sample.at - memory.since;
  if (!sample.stuck) {
    return due ? 'wake' : null;
  }
  switch (pane.state) {
    case 'human-draft':
      return age >= 5 * MINUTE ? 'alert' : null;
    case 'own-nudge-unsent':
      if (age < MINUTE) {
        return null;
      }
      return attempted || memory.resent ? 'alert' : 'resend';
    case 'dialog':
      return pane.safe ? 'continue' : 'alert';
    case 'login/setup':
    case 'usage-limit':
      return 'failover';
    case 'unreadable':
      return memory.count >= 3 ? 'restart' : null;
    default:
      return 'restart';
  }
};

/**
 * @param {Remedy|null} proposal - Intended recovery
 * @param {ParametersForPass} input - Latest controller evidence
 */
const prepareRemedy = (proposal, { guard, pending, settings, now, pane }) => {
  let remedy = proposal;
  if (!pane.restartable) {
    if (remedy === 'failover') {
      remedy = 'alert';
    } else if (remedy === 'restart') {
      remedy = null;
    }
  }
  const planned = structuredClone(guard);
  const eligible = {
    ...pending,
    jobs: pending.jobs.filter(
      job => (guard.jobNudges[job.id] ?? 0) < JOB_NUDGE_CAP
    ),
  };
  const cooldown = remedy === 'resend' ? 0 : settings.nudgeCooldownSec * 1000;
  const batch =
    remedy === 'resend' || remedy === 'wake'
      ? planBatch(planned, eligible, now, cooldown)
      : null;
  if (!batch && remedy === 'wake') {
    remedy = null;
  }
  if (!batch && remedy === 'resend') {
    remedy = 'alert';
  }
  if (batch?.type === 'nudge' && remedy === 'resend') {
    batch.recover = pane.input;
  }
  return { remedy, planned, batch };
};
/** @typedef {{pane:Snapshot,now:number,guard:GuardState,pending:PendingWork,settings:GuardSettings,lastToolAt:number,retry:boolean}} ParametersForPass */

/**
 * @param {Memory} memory - Copy of the last persisted history
 * @param {ParametersForPass} input - One pass
 */
export const assess = (memory, input) => {
  const { pane, now, guard, pending, settings, lastToolAt, retry } = input;
  const { since, delivered } = track(memory, guard, pending, now);
  const interval = settings.nudgeAfterIdleSec * 1000;
  const { state, hash } = pane;
  const normal = ['idle-empty', 'ghost-suggestion', 'working'].includes(state);
  const silent = now - Math.max(lastToolAt, delivered) >= 2 * interval;
  /** @type {string|null} */
  let stuck = normal ? null : state;
  if (normal && silent) {
    stuck = 'unresponsive';
  }
  const sample = { state, hash, at: now, stuck };
  observe(memory, sample, retry);
  memory.captures = [...memory.captures.slice(-2), pane.detail];
  const due =
    state !== 'working' &&
    now - since >= interval &&
    now - (guard.lastBatchAt ?? -Infinity) >= MINUTE;
  const attempted = !retry && Boolean(guard.submission?.attempted);
  const remedy = choose(memory, pane, { sample, due, attempted });
  return {
    sample,
    ...prepareRemedy(remedy, input),
    waiting: Number.isFinite(since),
  };
};

/**
 * Reserve the attempt before touching the session. A cap stays latched
 * across rolling windows and daemon restarts.
 * @param {Memory} memory - Working copy
 * @param {Remedy|null} remedy - Proposed response
 * @param {number} now - Check time
 * @returns {Action['action']|null} Allowed attempt
 */
export const reserve = (memory, remedy, now) => {
  if (!remedy || memory.paused || (remedy === 'alert' && memory.alerted)) {
    return null;
  }
  const times = (memory.attempts[remedy] ?? []).filter(
    at => now - at < 60 * MINUTE
  );
  if (times.length >= LIMIT) {
    memory.paused = true;
    return 'notify-cap';
  }
  if (now - (times.at(-1) ?? -Infinity) < MINUTE) {
    return null;
  }
  memory.attempts[remedy] = [...times, now];
  if (remedy === 'alert') {
    memory.alerted = true;
  }
  if (remedy === 'resend') {
    memory.resent = true;
  }
  return remedy;
};
