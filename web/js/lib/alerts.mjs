import { scrubText } from './log-text.mjs';

/** @import {LiveEvent} from '../types.d.ts' */
/** @typedef {{key:string,title:string,severity:string,action:string,events:LiveEvent[],resolved:boolean,ready:boolean}} AlertGroup */

const legacy = new Map([
  ['info', 'info'],
  ['error', 'critical'],
]);
const order = ['critical', 'warning', 'info', 'success'];

/** Keep identifiers in destinations, including for pre-upgrade events.
 * @param {unknown} value - Display field */
export const plain = value =>
  scrubText(String(value ?? ''))
    .replaceAll(/\b[a-z]+_[a-z0-9]{20,}\b/gi, '')
    .replaceAll(/\b[\da-f]{40,64}\b/gi, sha => sha.slice(0, 7))
    .trim();

/** @param {LiveEvent[]} events - Newest first */
function resolvePages(events) {
  const closed = new Set();
  return events.map(e => {
    const d = e.data;
    const ref = d.accountId ?? d.orchestratorId ?? e.subject?.id;
    if (d.resolves) {
      closed.add(JSON.stringify([d.resolves, ref]));
    }
    const resolved =
      d.resolved || closed.has(JSON.stringify([d.kind, d.workId ?? ref]));
    if (d.kind === 'usage.high') {
      closed.add(JSON.stringify([d.kind, ref]));
    }
    return { event: e, ref, resolved: Boolean(resolved) };
  });
}

/** Partition occurrences at recovery boundaries before sorting the groups.
 * @param {LiveEvent[]} events - Newest first
 * @param {Map<string,string>} names - Visible subjects
 * @param {string} query - Search */
export function groupAlerts(events, names, query = '') {
  /** @type {Map<string,AlertGroup>} */
  const groups = new Map();

  for (const { event, ref, resolved } of resolvePages(events)) {
    const d = event.data;
    const ready =
      d.status === 'approved' && d.kind === 'review.autopilot' && !resolved;
    const title = plain(d.alertTitle ?? d.text) || 'Alert';
    const severity = d.severity ?? legacy.get(d.level) ?? 'warning';
    const action = resolved ? '' : (d.cta ?? '');
    const key = ready
      ? 'ready'
      : JSON.stringify([resolved, d.dedupeKey ?? [d.kind, ref, title]]);
    const group = groups.get(key);
    if (group) {
      group.events.push(event);
    } else {
      groups.set(key, {
        title,
        key,
        severity,
        action,
        events: [event],
        ready,
        resolved,
      });
    }
  }
  return matching([...groups.values()], names, query);
}

/** @param {AlertGroup[]} groups - Grouped alerts
 * @param {Map<string,string>} names - Subjects
 * @param {string} query - Search */
function matching(groups, names, query) {
  const needle = query.trim().toLowerCase();
  return groups
    .filter(
      g =>
        !needle ||
        g.events.some(e =>
          [
            g.title,
            g.severity,
            e.data.kind,
            e.data.subjectTitle,
            names.get(e.subject?.id ?? ''),
            e.data.sha,
            JSON.stringify(e.data.details),
          ]
            .join(' ')
            .toLowerCase()
            .includes(needle)
        )
    )
    .toSorted(
      (a, b) =>
        Number(Boolean(b.action)) - Number(Boolean(a.action)) ||
        order.indexOf(a.severity) - order.indexOf(b.severity) ||
        b.events[0].at - a.events[0].at
    );
}
