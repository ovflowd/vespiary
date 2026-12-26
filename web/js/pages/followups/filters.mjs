import { sentenceCase } from '../../lib/format.mjs';

/** What each class of defect is called. The reviewers' contract names them.
 * @type {Record<string,string>} */
const CLASSES = {
  'access-control': 'Security',
  'draft-loss': 'Lost draft',
  'stale-write': 'Overwritten change',
  'lease-retry-race': 'Retry race',
  'upgrade-break': 'Upgrade',
  'crash-wedge': 'Crash or hang',
  'ux-polish': 'Polish',
  'test-gap': 'Missing test',
};

/** @param {string} name - Stored class
 * @returns {string} e.g. `Lost draft` */
export const classLabel = name =>
  CLASSES[name] ?? sentenceCase(name.replaceAll('-', ' '));

/** @param {any} item - Registry entry
 * @returns {string} Where the defect is, which names its buttons */
export const siteOf = ({ finding: { location } }) =>
  `${location.file}:${location.line}`;

export const statuses = ['Open', 'Job queued', 'Exported', 'Dismissed'];
/** The daemon closes most of these by itself.
 * @param {string} status - Stored state
 * @returns {string} The user-facing label for the finding status
 */
export const statusLabel = status =>
  status === 'Dismissed' ? 'Closed' : status;
export const defaults = {
  search: '',
  project: '',
  category: '',
  severity: '',
  status: 'Open',
};

/**
 * @param {any} item - Registry entry
 * @returns {"Open" | "Dismissed" | "Exported" | "Job queued"} The status
 * implied by the finding's disposition and job
 */
export function statusOf(item) {
  if (item.dismissedAt) {
    return 'Dismissed';
  }
  if (item.issueUrl) {
    return 'Exported';
  }
  return item.jobId ? 'Job queued' : 'Open';
}

/** @param {any[]} items - Visible registry
 * @param {typeof defaults} filters - Active controls
 * @returns {{rows: typeof items; counts: Record<string, number>}} Matching rows
 * and counts by status
 */
export function filterFindings(items, filters) {
  const term = filters.search.trim().toLowerCase();
  const counts = Object.fromEntries(statuses.map(status => [status, 0]));
  const rows = items.filter(item => {
    const { finding: f } = item;
    if (
      (filters.project && filters.project !== item.project) ||
      (filters.category && filters.category !== f.class) ||
      (filters.severity && filters.severity !== f.severity)
    ) {
      return false;
    }
    if (
      term &&
      ![
        item.project,
        item.workTitle,
        f.class,
        f.suggestion,
        f.reproduction,
        f.location.symbol,
        `${f.location.file}:${f.location.line}`,
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    ) {
      return false;
    }
    const status = statusOf(item);
    counts[status]++;
    return status === filters.status;
  });
  return { rows, counts };
}

/** @param {any[]} page - Current filtered page
 * @param {string[]} ids - Checked records
 * @returns {{selected: typeof page; queueable: boolean; exportable: boolean}}
 * Selected findings and flags for allowed bulk operations
 */
export function bulkScope(page, ids) {
  const checked = new Set(ids);
  const selected = page.filter(
    item => checked.has(item.id) && statusOf(item) === 'Open'
  );
  const queueable =
    selected.length > 0 &&
    selected.length <= 100 &&
    selected.every(item => item.projectId === selected[0].projectId);
  return {
    selected,
    queueable,
    exportable:
      selected.length > 0 &&
      selected.every(item => item.canExport && !item.privateContext),
  };
}
