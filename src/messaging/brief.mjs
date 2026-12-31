import { MINUTE_MS, DAY_MS } from '#core/constants.mjs';
import { cutMark, cutText } from '#core/text.mjs';
import { LEVELS } from '#janitor/constants.mjs';
import { pressureLevel } from '#janitor/janitor.mjs';
import { countedAlerts } from '#services/alerts.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import {
  BRIEF_ALERT_CHARS,
  BRIEF_BOARD_CHARS,
  BRIEF_BOARD_LINES,
  BRIEF_LATE_LIMIT_MS,
  BRIEF_NAMESPACE,
  BRIEF_JOBS_SCANNED,
  BRIEF_ORCHESTRATOR_WARNINGS,
} from './constants.mjs';
import { compact } from './format.mjs';
import { unlisted } from './markup.mjs';
import { enqueueInternal } from './outbox.mjs';
import { oneLine, shorten, todo } from './style.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */

/** @typedef {Awaited<ReturnType<Services['nodes']['list']>>} NodeList */

/**
 * Reads the local date, minutes since midnight and a readable date in a time
 * zone.
 *
 * @param {number} at - Epoch milliseconds
 * @param {string} timezone - IANA time zone
 * @returns {{ date: string, minutes: number, label: string }} `YYYY-MM-DD`,
 * minutes, and "Mon YYYY-MM-DD"
 */
export const localTime = (at, timezone) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const { year, month, day, hour, minute, weekday } = Object.fromEntries(
    parts.map(part => [part.type, part.value])
  );
  const date = `${year ?? ''}-${month ?? ''}-${day ?? ''}`;

  return {
    date,
    minutes: Number(hour ?? '') * 60 + Number(minute ?? ''),
    label: `${weekday ?? ''} ${date}`,
  };
};

/**
 * The at-a-glance lines the brief opens with and `/status` answers:
 * orchestrator, queue, open asks, usage.
 *
 * @param {Services} services - Jobs, requests, approvals, usage and the event
 * log
 * @param {number} now - Current time
 * @param {boolean} [includeApprovals] - Include the pending approval count for live status
 * @returns {Promise<{ orchestrator: string, lines: string[], groupLines: string[] }>} The
 * orchestrator state and the lines
 */
export const statusLines = async (services, now, includeApprovals = true) => {
  const state = await services.eventsLog.orchestratorState();
  const counts = await services.jobs.counts();
  const requests = await services.requests.countOpen();
  const usage = await services.usage.totals({ since: now - DAY_MS });
  const orchestrator =
    typeof state?.data.state === 'string' ? state.data.state : 'unknown';
  const cost = usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(2)}` : '';

  let requestsLine = `**Requests** ${requests} open`;
  if (includeApprovals) {
    const approvals = await services.approvals.countPending();
    requestsLine += ` · **Approvals** ${approvals} pending`;
  }
  const groupLines = [
    `**Jobs** ${counts.running + counts.leased} running, ${counts.queued} queued, ${counts.parked} parked`,
    requestsLine,
  ];
  return {
    orchestrator,
    groupLines,
    lines: [
      `**Orchestrator** ${orchestrator}`,
      ...groupLines,
      `**Tokens (24 h)** ${compact(usage.inputTokens)} in, ${compact(usage.outputTokens)} out${cost}`,
    ],
  };
};

/**
 * Describes data disk use per node and the janitor mode it puts the node in.
 *
 * @param {NodeList} nodes - Cluster nodes with their stats
 * @param {{ diskPressurePct: number, diskCriticalPct: number }} thresholds
 * - Janitor thresholds
 * @returns {string} The disk line
 */
const diskLine = (nodes, thresholds) => {
  const parts = nodes.flatMap(node => {
    const pct = /** @type {{ dataDisk?: { pct?: unknown } | null }} */ (
      node.stats
    ).dataDisk?.pct;

    if (typeof pct !== 'number') {
      return [];
    }

    const level = pressureLevel(pct, thresholds);
    const mode = level > 0 ? ` (janitor in ${LEVELS[level]} mode)` : '';

    return [`${oneLine(node.name)} ${Math.round(pct)}%${mode}`];
  });

  return `**Disk** ${parts.length ? parts.join(', ') : 'no data yet'}`;
};

/**
 * Counts alerts since a time by kind, for the brief's alert line.
 *
 * @param {Services} services - Event log access
 * @param {number} since - Oldest alert counted
 * @returns {Promise<string>} "kind xN" pairs, sorted, or "none"
 */
const alertSummary = async (services, since) => {
  /** @type {VespiaryEvent[]} */
  const alerts = await services.eventsLog.recent({
    types: ['alert'],
    limit: BRIEF_JOBS_SCANNED,
  });
  const recent = alerts.filter(event => event.at >= since);
  const labels = countedAlerts(recent).map(({ data }) => {
    const label = [
      data.subjectTitle,
      data.alertTitle ?? data.kind ?? data.level ?? 'alert',
    ]
      .filter(Boolean)
      .join(' · ');
    return `${oneLine(label)} x${data.count}`;
  });
  const sorted = labels.toSorted();
  let summary = '';
  for (const [index, label] of sorted.entries()) {
    const next = summary ? `${summary}, ${label}` : label;
    if (next.length > BRIEF_ALERT_CHARS) {
      return `${summary ? `${summary}, ` : ''}… +${sorted.length - index} more alert groups`;
    }
    summary = next;
  }
  return summary || 'none';
};

/**
 * Counts the jobs that finished in the last day, by outcome.
 *
 * @param {Services} services - Jobs access
 * @param {number} since - Oldest finish counted
 * @returns {Promise<string>} The "last 24 h" line
 */
const finishedLine = async (services, since) => {
  const finished = await services.jobs.list({
    state: ['succeeded', 'failed', 'parked'],
    limit: BRIEF_JOBS_SCANNED,
  });
  const recent = finished.filter(
    job => (job.finishedAt ?? job.updatedAt) >= since
  );
  const by = Object.groupBy(recent, job => job.state);
  const [done, failed, parked] = /** @type {const} */ ([
    'succeeded',
    'failed',
    'parked',
  ]).map(state => by[state]?.length ?? 0);

  return `**Last 24 h** ${done} done, ${failed} failed, ${parked} parked`;
};

/**
 * @param {string} text - Lines of the board
 * @returns {string} Them as a quote, so that none passes for Vespiary's own
 */
const quotedLines = text =>
  // Every other kind of line break shows as a mark.
  visibleText(text)
    .split('\n')
    .map(line => `> ${unlisted(line)}`)
    .join('\n');

/**
 * The board's first lines, when the board has any text.
 *
 * @param {Services} services - Board access
 * @returns {Promise<string[]>} A blank line, a heading and the excerpt, or
 * nothing
 */
const boardSection = async services => {
  const board = await services.board.get();
  const text = board.text.trim();

  if (!text) {
    return [];
  }

  const excerpt = text.split('\n').slice(0, BRIEF_BOARD_LINES).join('\n');

  // The excerpt can be shorter than the words that say it is one, so they
  // come on top of it.
  const shown = excerpt.trimEnd();
  const short = shown.length < text.length && shown.length <= BRIEF_BOARD_CHARS;

  return [
    '',
    '**Board**',
    short
      ? `${quotedLines(shown)}${cutMark(text.length - shown.length)}`
      : cutText(text, BRIEF_BOARD_CHARS, { wrap: quotedLines }),
  ];
};

/**
 * Builds the daily brief: orchestrator, queue, the last 24 hours of jobs, usage
 * and alerts, cluster, disk and the board.
 *
 * @param {Services} services - Every service the brief reads
 * @param {{ now: number, timezone: string }} options - Current time and the
 * instance time zone
 * @returns {Promise<{text:string,groupText:string}>} The private brief and public counts
 */
export const briefMessages = async (services, { now, timezone }) => {
  const since = now - DAY_MS;
  const status = await statusLines(services, now, false);
  const finished = await finishedLine(services, since);
  const nodes = await services.nodes.list();
  const janitor = await services.settings.get('janitor');
  const alerts = await alertSummary(services, since);
  const board = await boardSection(services);
  const { orchestrator } = status;
  const draining = nodes.filter(node => node.draining).length;
  const date = `**${localTime(now, timezone).label}**`;
  const warning = Object.hasOwn(BRIEF_ORCHESTRATOR_WARNINGS, orchestrator)
    ? BRIEF_ORCHESTRATOR_WARNINGS[
        /** @type {keyof typeof BRIEF_ORCHESTRATOR_WARNINGS} */ (orchestrator)
      ]
    : null;
  const lines = [
    date,
    // First, since a long brief is cut at its end.
    ...(warning
      ? [
          `**The orchestrator is ${warning}.**\n${todo('check it with `vespiary orchestrator status`.')}`,
        ]
      : []),
    ...status.lines,
    finished,
    `**Nodes** ${nodes.length}${draining ? ` (${draining} draining)` : ''}`,
    diskLine(nodes, janitor),
    `**Alerts (24 h)** ${alerts}`,
  ];

  const { publicUrl } = await services.settings.get('instance');

  return {
    text: shorten([...lines, ...board].join('\n'), publicUrl, '/'),
    groupText: [date, ...status.groupLines, finished].join('\n'),
  };
};

/**
 * Tells whether the brief is due now: on or after `dailyBrief` local time, at
 * most `BRIEF_LATE_LIMIT_MS` late, once per local day.
 *
 * @param
 * {{ now: number, timezone: string, dailyBrief: string | null, lastDate: string | null }}
 * options - Time, zone, `HH:MM`, last brief date
 * @returns {{ due: boolean, date: string, skip: boolean }} `skip`: too late
 * today, record the day without sending
 */
export const briefDue = ({ now, timezone, dailyBrief, lastDate }) => {
  const local = localTime(now, timezone);

  if (!dailyBrief || lastDate === local.date) {
    return { due: false, date: local.date, skip: false };
  }

  const [hours, minutes] = dailyBrief.split(':').map(Number);
  const target = Number(hours) * 60 + Number(minutes);

  if (local.minutes < target) {
    return { due: false, date: local.date, skip: false };
  }

  const late = (local.minutes - target) * MINUTE_MS > BRIEF_LATE_LIMIT_MS;

  return { due: !late, date: local.date, skip: late };
};

/**
 * Queues the daily brief when it is due, and records the day it was sent (or
 * skipped).
 *
 * @param {Services} services - Every service the brief reads, and the outbox
 * @param {{ now: number, timezone: string, dailyBrief: string | null }} options
 * - Current time, time zone and `HH:MM`
 * @returns {Promise<boolean>} True when a brief was queued
 */
export const sendDueBrief = async (services, { now, timezone, dailyBrief }) => {
  const stored = await services.kv.get(BRIEF_NAMESPACE, 'lastDate');
  const decision = briefDue({
    now,
    timezone,
    dailyBrief,
    lastDate: typeof stored === 'string' ? stored : null,
  });

  if (!decision.due && !decision.skip) {
    return false;
  }

  /** @type {Awaited<ReturnType<typeof briefMessages>> | undefined} */
  let brief;
  if (decision.due) {
    brief = await briefMessages(services, { now, timezone });
  }
  // Commit the day and the outbox entry together, even across leader changes.
  return services.kv.transaction(async () => {
    const claimed = await services.kv.compareAndSet(
      BRIEF_NAMESPACE,
      'lastDate',
      stored,
      decision.date
    );
    if (!claimed || !brief) {
      return false;
    }
    await enqueueInternal(
      services,
      { kind: 'brief', category: 'brief', ...brief },
      now
    );
    return true;
  });
};

/**
 * @param {Services} services - Brief data
 * @param {{now:number, timezone:string}} options - Current time and zone
 * @returns {Promise<string>} The full private brief
 */
export const buildBrief = async (services, options) => {
  const brief = await briefMessages(services, options);
  return brief.text;
};
