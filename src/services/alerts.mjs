import { cutText } from '#core/text.mjs';

/** @import { Subject } from './types.d.ts' */
/** @import {VespiaryEvent} from '#core/types.d.ts' */

const TITLE_CHARS = 110;

const titles = new Map([
  ['node.stale', 'Node stopped responding'],
  ['node.recovered', 'Node recovered'],
  ['executor.provider_exhausted', 'All provider accounts at usage limit'],
  ['executor.provider_available', 'Provider capacity restored'],
  ['orchestrator.usage_limited', 'Orchestrator paused at usage limit'],
  ['orchestrator.usage_restored', 'Orchestrator is working again'],
  ['security', 'Security warning'],
]);

/** Titles for alerts whose text can be too long to be one. */
const summaries = new Map([
  ['agent_port', "Jobs can listen on the dashboard's port"],
  [
    'agent_port_closed',
    "New jobs can no longer listen on the dashboard's port",
  ],
  ['agent_unit', 'The agent unit is from an earlier release'],
  ['branch.conflict', 'Branch conflicts with its target'],
  ['branch.unsaved', 'Branch not pushed'],
  ['chat_key', 'Private chats are not encrypted: wrong master key'],
  ['clone.damaged', 'A git clone is damaged'],
  ['clone.damaged_works', 'The damaged git clones are sound again'],
  ['clone.repaired', 'A damaged git clone was repaired'],
  ['empty_store', 'This may be the wrong database'],
  ['executor.disk_full', 'No jobs start: the disk is almost full'],
  ['executor.disk_full_works', 'The disk has room again'],
  ['executor.git_sandbox', 'No jobs start: the Git sandbox does not work'],
  ['executor.git_sandbox_works', 'The Git sandbox works again'],
  ['executor.launch', 'No jobs start: a node cannot launch them'],
  ['executor.launch_works', 'Jobs start again'],
  ['git_version', 'Git is missing or too old'],
  ['home', "Access of jobs to the daemon's files"],
  ['hooks', 'Security hooks need repair'],
  ['integration.host_key_changed', 'Host key of a file remote changed'],
  ['master_key', 'The master key does not open every stored secret'],
  ['merge.older_member', 'A cluster member lands on one approval'],
  [
    'orchestrator.account_waiting',
    'Unsent text keeps the orchestrator on its old account',
  ],
  ['orchestrator.blocked', 'Orchestrator cannot be woken'],
  ['orchestrator.dialog', 'Orchestrator waits at a confirmation dialog'],
  ['orchestrator.failed', 'Orchestrator does not start'],
  ['orchestrator.needs_login', 'Orchestrator needs a sign-in'],
  ['orchestrator.needs_setup', 'Orchestrator needs its first-run setup'],
  ['orchestrator.prompt', 'Orchestrator waits for an answer to a prompt'],
  ['orchestrator.prompt_cleared', 'Orchestrator prompt is gone'],
  ['orchestrator.termination_failed', 'Old orchestrator session still runs'],
  ['source.write_conflict', 'Changes not written back, the remote changed'],
  ['source.write_failed', 'Changes could not be written back'],
  ['updates.security', 'Security updates available'],
  ['updates.security.resolved', 'No security updates left'],
]);

/** Alerts that hold only while their orchestrator stays in one state. */
export const screenStates = new Map([
  ['orchestrator.stale', 'stale'],
  ['orchestrator.needs_login', 'needs_login'],
  ['orchestrator.needs_setup', 'needs_setup'],
]);

const recoveries = new Map([
  ['agent_port_closed', 'agent_port'],
  ['node.recovered', 'node.stale'],
  ['executor.provider_available', 'executor.provider_exhausted'],
  ['orchestrator.usage_restored', 'orchestrator.usage_limited'],
  ['orchestrator.moved', 'orchestrator.usage_limited'],
  ['orchestrator.prompt_cleared', 'orchestrator.prompt'],
  ['disk.normal', 'disk'],
  ['usage.normal', 'usage.high'],
  ['capacity.normal', 'capacity.memory'],
  ['daemon.normal', 'daemon.slow'],
  ['queue.recovered', 'queue.stalled'],
  ['runner.recovered', 'runner.down'],
  ['updates.security.resolved', 'updates.security'],
  ['executor.git_sandbox_works', 'executor.git_sandbox'],
  ['executor.disk_full_works', 'executor.disk_full'],
  ['executor.launch_works', 'executor.launch'],
  ['clone.damaged_works', 'clone.damaged'],
]);

/** Alerts about one lasting condition, whatever their text says this time. */
const conditions = new Set([...recoveries.values(), ...screenStates.keys()]);

/** Keep legacy diagnostics out of human-facing labels.
 * @param {unknown} value - Producer message
 * @param {number} [shown] - How many of an id's last characters stay
 * @returns {string} The message without a job prefix, with ids and hashes
 * shortened.
 */
const readable = (value, shown = 6) =>
  String(value ?? '')
    .replace(/^Job\s+j_[a-z0-9]{20,}\s*:\s*/i, '')
    .replaceAll(/\b[a-z]+_[a-z0-9]{20,}\b/gi, id => id.slice(id.length - shown))
    .replaceAll(/\b[\da-f]{40,64}\b/gi, sha => sha.slice(0, 7))
    .replace(/^Job\s*:\s*/, '')
    .trim();

const levels = new Map([
  ['error', 'critical'],
  ['info', 'info'],
]);

/** @param {unknown} level - Log level
 * @param {boolean} recovered - Recovery event
 * @returns {string} The display level; unknown log levels count as warnings.
 */
function severityOf(level, recovered) {
  return recovered ? 'success' : (levels.get(String(level)) ?? 'warning');
}

/** @param {string} kind - Alert family
 * @param {string|undefined} subject - Target
 * @param {unknown} severity - Display level
 * @returns {'Wake' | 'Open job' | 'Open log' | null} The button to offer, or
 * null when nothing needs doing.
 */
function actionOf(kind, subject, severity) {
  if (kind === 'orchestrator.stale') {
    return 'Wake';
  }
  if (severity !== 'critical' && severity !== 'warning') {
    return null;
  }
  return subject === 'job' ? 'Open job' : 'Open log';
}

/** News that asks nothing of anyone. Approved work still has to land.
 * @param {Record<string,unknown>} data - Alert fields, or those of an old one
 * @returns {boolean} True for informational or success news without a landing
 * to do.
 */
export const isNotice = ({ severity, level, cta }) =>
  ['info', 'success'].includes(String(severity ?? level)) && cta !== 'Land';

/** @param {string} kind - Producer
 * @param {string} message - Legacy description
 * @returns {string | undefined} The fixed title of the kind, else one derived
 * from the message.
 */
function titleOf(kind, message) {
  const title = titles.get(kind);
  if (title || !message) {
    return title ?? kind.replaceAll(/[._]/g, ' ');
  }
  return message.length > TITLE_CHARS && summaries.has(kind)
    ? summaries.get(kind)
    : cutText(message, TITLE_CHARS, { where: 'the alert says it all' });
}

/** What tells one alert of a kind from another. It leaves ids out, as the keys
 * of alerts did before titles kept a part of them.
 * @param {string} kind - Producer
 * @param {Record<string,unknown>} data - Producer fields
 * @returns {{} | undefined} The title without ids
 */
const identityOf = (kind, data) =>
  data.alertTitle ?? titleOf(kind, readable(data.text, 0));

/** Normalize before persistence so bus and history consumers see the same fields.
 * @param {Subject|null} subject - Event reference
 * @param {Record<string,unknown>} data - Producer fields
 * @returns {{ kind: string, severity: {}, alertTitle: {} | undefined, cta: {} |
 * null, count: number, details: {}, dedupeKey: string, resolves?: {} }} The
 * alert fields in their canonical shape.
 */
export function structuredAlert(subject, data) {
  const kind = String(data.kind ?? 'general');
  const recovered = data.resolves ?? recoveries.get(kind);
  const severity = data.severity ?? severityOf(data.level, Boolean(recovered));
  const ref = data.orchestratorId ?? subject?.id ?? '';
  const message = readable(data.text);
  const title = data.alertTitle ?? titleOf(kind, message);
  const action = data.cta ?? actionOf(kind, subject?.kind, severity);
  return {
    ...data,
    kind,
    severity,
    alertTitle: title,
    cta: action,
    count: 1,
    details: data.details ?? { message: message === title ? '' : message },
    dedupeKey: JSON.stringify([
      kind,
      ref,
      data.accountId,
      data.status ?? (conditions.has(kind) ? kind : identityOf(kind, data)),
    ]),
    ...(recovered ? { resolves: recovered } : {}),
  };
}

/** Count occurrences by the same identity across delivery channels.
 * @param {VespiaryEvent[]} events - Newest first
 * @returns {(VespiaryEvent & { data: { count: number } })[]} The newest event
 * of each identity with its number of occurrences.
 */
export function countedAlerts(events) {
  const groups = Map.groupBy(events, e => e.data.dedupeKey ?? e.id);
  return Array.from(groups.values(), rows => ({
    ...rows[0],
    data: Object.assign({}, rows[0].data, { count: rows.length }),
  }));
}
