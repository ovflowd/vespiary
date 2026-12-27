import { scrubText } from './log-text.mjs';

/** @import { LiveEvent, Right } from '../types.d.ts' */
/** @typedef {{key:string,title:string,severity:string,action:string,events:LiveEvent[],resolved:boolean,stale:boolean,ready:boolean}} AlertGroup */

const legacy = new Map([
  ['info', 'info'],
  ['error', 'critical'],
]);
const order = ['critical', 'warning', 'info', 'success'];

/** Keep identifiers in destinations, including for pre-upgrade events.
 * @param {unknown} value - Display field
 * @returns {string} The display text with sensitive identifiers removed.
 */
export const plain = value =>
  scrubText(String(value ?? ''))
    .replaceAll(
      /\bon node (n_[a-z0-9]{20,})\b/gi,
      (_, id) => `on node ${id.slice(0, 10)}`
    )
    .replaceAll(/\b[a-z]+_[a-z0-9]{20,}\b/gi, '')
    .replaceAll(/\b[\da-f]{40,64}\b/gi, sha => sha.slice(0, 7))
    .trim();

/** What only some people may do about an alert, by the right it takes.
 * @type {Map<string,Right>} */
const restricted = new Map([
  ['Wake', 'operate'],
  ['Land', 'land'],
  ['Decide', 'approve'],
]);

/** What someone can do about an alert, empty when that is nothing.
 * @param {Record<string,any>} d - Alert fields
 * @param {string} severity - Display level
 * @param {(right:Right)=>boolean} may - Viewer rights
 * @returns {string} The permitted action label, or an empty string when the alert has no action.
 */
function actionOf({ resolved, cta }, severity, may) {
  const right = restricted.get(cta);
  const notice = ['info', 'success'].includes(severity) && cta !== 'Land';
  return resolved || notice || (right && !may(right)) ? '' : (cta ?? '');
}

/** Group repeats, with alerts that are over apart from open ones and by reason.
 * @param {LiveEvent[]} events - Newest first
 * @param {Map<string,string>} names - Visible subjects
 * @param {string} query - Search
 * @param {(right:Right)=>boolean} may - Viewer rights
 * @returns {AlertGroup[]} Alert groups filtered by the search query and sorted for display.
 */
export function groupAlerts(events, names, query = '', may = () => true) {
  const groups = Map.groupBy(events, ({ id, subject, data: d }) => {
    if (isReady(d)) {
      return JSON.stringify(['ready', Boolean(d.stale)]);
    }
    const ref = d.accountId ?? d.orchestratorId ?? subject?.id ?? id;
    return JSON.stringify([
      Boolean(d.resolved),
      d.resolution,
      d.dedupeKey ?? [d.kind, ref, d.alertTitle ?? d.text],
    ]);
  });
  return matching(
    Array.from(groups, ([key, repeats]) => {
      const [{ data: d }] = repeats;
      const severity = d.severity ?? legacy.get(d.level) ?? 'warning';
      return {
        key,
        severity,
        title: plain(d.alertTitle ?? d.text) || 'Alert',
        action: actionOf(d, severity, may),
        events: repeats,
        ready: isReady(d),
        resolved: Boolean(d.resolved),
        stale: Boolean(d.stale),
      };
    }),
    names,
    query
  );
}

/** Reviewed work that waits to land. With accepted findings it still needs an
 * approved review.
 * @param {Record<string,any>} d - Alert fields
 * @returns {boolean} Whether an approved review can be landed.
 */
const isReady = d =>
  d.status === 'approved' &&
  (d.verdict ?? 'APPROVED') === 'APPROVED' &&
  d.kind === 'review.autopilot' &&
  !d.resolved;

/** Whether someone has to do something now. A limit that resets by itself
 * needs nobody, and an old alert no longer asks.
 * @param {AlertGroup} group - Repeats of one alert
 * @returns {boolean} Whether someone needs to act on this unresolved alert.
 */
export const needsAction = ({ resolved, stale, action, events: [event] }) =>
  Boolean(action) &&
  !resolved &&
  !stale &&
  !('resetsAt' in (event.data.details ?? {}));

/** What waits for someone comes first and what is old last.
 * @param {AlertGroup} group - Repeats of one alert
 * @returns {number} A sort priority that places actionable alerts first and stale alerts last.
 */
const rank = group => (group.stale ? 2 : Number(!needsAction(group)));

/** @param {AlertGroup[]} groups - Grouped alerts
 * @param {Map<string,string>} names - Subjects
 * @param {string} query - Search
 * @returns {AlertGroup[]} Alert groups whose text or related events match the search.
 */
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
            e.data.resolution,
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
        rank(a) - rank(b) ||
        order.indexOf(a.severity) - order.indexOf(b.severity) ||
        b.events[0].at - a.events[0].at
    );
}
