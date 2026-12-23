export const statuses = ['Open', 'Job queued', 'Exported', 'Dismissed'];
/** The daemon closes most of these by itself.
 * @param {string} status - Stored state */
export const statusLabel = status =>
  status === 'Dismissed' ? 'Closed' : status;
export const defaults = {
  search: '',
  project: '',
  category: '',
  severity: '',
  status: 'Open',
};

/** @param {any} item - Registry entry */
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
 * @param {typeof defaults} filters - Active controls */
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
 * @param {string[]} ids - Checked records */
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
