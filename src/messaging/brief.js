import { LEVELS, pressureLevel } from "../janitor/janitor.js";
import { compact, truncate } from "./format.js";

/** @import { Services } from '../services/index.js' */

const DAY_MS = 86_400_000;
/** A brief missed by more than this (daemon down at the time) is skipped for the day instead of sent late. */
const LATE_LIMIT_MS = 2 * 3_600_000;
export const BRIEF_NAMESPACE = "messaging-brief";

/**
 * Local date, minutes since midnight and a readable date in a time zone.
 * @param {number} at
 * @param {string} timezone
 */
export function localTime(at, timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (/** @type {string} */ type) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
    label: `${get("weekday")} ${get("year")}-${get("month")}-${get("day")}`,
  };
}

/**
 * The at-a-glance lines the brief opens with and `/status` answers: orchestrator, queue, open asks, usage.
 * @param {Services} services
 * @param {number} now
 */
export async function statusLines(services, now) {
  const state = await services.eventsLog.latest("orchestrator.state");
  const counts = await services.jobs.counts();
  const requests = await services.requests.countOpen();
  const approvals = await services.approvals.countPending();
  const usage = await services.usage.totals({ since: now - DAY_MS });
  const orchestrator = typeof state?.data.state === "string" ? state.data.state : "unknown";
  const cost = usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(2)}` : "";
  return {
    orchestrator,
    lines: [
      `\u{1F9E0} **Orchestrator** ${orchestrator}`,
      `⚙️ **Jobs** ${counts.running + counts.leased} running, ${counts.queued} queued, ${counts.parked} parked`,
      `\u{1F4E8} **Requests** ${requests} open · \u{1F510} **Approvals** ${approvals} pending`,
      `\u{1FA99} **Tokens (24 h)** ${compact(usage.inputTokens)} in, ${compact(usage.outputTokens)} out${cost}`,
    ],
  };
}

/**
 * Data disk use per node and the janitor mode it puts the node in.
 * @param {Awaited<ReturnType<Services['nodes']['list']>>} nodes
 * @param {{ diskPressurePct: number, diskCriticalPct: number }} thresholds
 */
function diskLine(nodes, thresholds) {
  const parts = nodes.flatMap((node) => {
    const pct = /** @type {{ dataDisk?: { pct?: unknown } | null }} */ (node.stats).dataDisk?.pct;
    if (typeof pct !== "number") return [];
    const level = pressureLevel(pct, thresholds);
    return [`${node.name} ${Math.round(pct)}%${level > 0 ? ` (⚠️ janitor in ${LEVELS[level]} mode)` : ""}`];
  });
  return `\u{1F4BE} **Disk** ${parts.length ? parts.join(", ") : "no data yet"}`;
}

/**
 * The daily brief: orchestrator, queue, the last 24 hours of jobs, usage and alerts, cluster, disk and the board.
 * @param {Services} services
 * @param {{ now: number, timezone: string }} options
 */
export async function buildBrief(services, { now, timezone }) {
  const since = now - DAY_MS;
  const status = await statusLines(services, now);
  const finished = await services.jobs.list({ state: ["succeeded", "failed", "parked"], limit: 1000 });
  const recent = finished.filter((job) => (job.finishedAt ?? job.updatedAt) >= since);
  const nodes = await services.nodes.list();
  const janitor = await services.settings.get("janitor");
  const alerts = await services.eventsLog.recent({ types: ["alert"], limit: 1000 });
  const board = await services.board.get();

  /** @type {Map<string, number>} */
  const alertKinds = new Map();
  for (const alert of alerts.filter((event) => event.at >= since)) {
    const kind = String(alert.data.kind ?? alert.data.level ?? "alert");
    alertKinds.set(kind, (alertKinds.get(kind) ?? 0) + 1);
  }
  const by = (/** @type {string} */ wanted) => recent.filter((job) => job.state === wanted).length;
  const { orchestrator } = status;
  const draining = nodes.filter((node) => node.draining).length;

  const lines = [
    `**${localTime(now, timezone).label}**`,
    ...status.lines,
    `\u{1F4C5} **Last 24 h** ${by("succeeded")} done, ${by("failed")} failed, ${by("parked")} parked`,
    `\u{1F5A5}️ **Nodes** ${nodes.length}${draining ? ` (${draining} draining)` : ""}`,
    diskLine(nodes, janitor),
    `\u{1F514} **Alerts (24 h)** ${
      alertKinds.size
        ? [...alertKinds]
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([kind, count]) => `${kind} x${count}`)
            .join(", ")
        : "none"
    }`,
  ];
  if (orchestrator === "stale" || orchestrator === "failed") {
    lines.push(`⚠️ **The orchestrator is ${orchestrator}**: check it with \`vespiary orchestrator status\``);
  }
  const boardText = board.text.trim();
  if (boardText) lines.push("", "**Board**", truncate(boardText.split("\n").slice(0, 8).join("\n"), 800));
  return lines.join("\n");
}

/**
 * Whether the brief is due now: on or after `dailyBrief` local time, at most `LATE_LIMIT_MS` late, once per local day.
 * @param {{ now: number, timezone: string, dailyBrief: string | null, lastDate: string | null }} options
 * @returns {{ due: boolean, date: string, skip: boolean }}  `skip`: too late today, record the day without sending
 */
export function briefDue({ now, timezone, dailyBrief, lastDate }) {
  const local = localTime(now, timezone);
  if (!dailyBrief || lastDate === local.date) return { due: false, date: local.date, skip: false };
  const [hours, minutes] = dailyBrief.split(":").map(Number);
  const target = Number(hours) * 60 + Number(minutes);
  if (local.minutes < target) return { due: false, date: local.date, skip: false };
  const late = (local.minutes - target) * 60_000 > LATE_LIMIT_MS;
  return { due: !late, date: local.date, skip: late };
}
