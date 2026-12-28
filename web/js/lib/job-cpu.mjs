/** Keep old workers' unverified quotas distinct from kernel readings.
 * @param {any} job - Job detail or queue entry
 * @returns {[string,string][]} CPU rows shared by the dashboard and CLI
 */
export function cpuRows(job) {
  const report = job.resources?.cpu ?? {};
  const request = job.metadata?.cpu ?? {};
  const pending = ['queued', 'leased'].includes(job.state);
  /** @type {[string,string][]} */
  const rows = [];
  addCores(rows, report, request, { pending, legacy: job.resources?.cpuQuota });
  const affinity = report.affinity ?? request.affinity;
  if (typeof affinity === 'string') {
    const actual = report.actualAffinity
      ? `${report.actualAffinity} effective`
      : 'Unverified';
    rows.push([
      'CPU affinity',
      pending ? `${affinity} requested` : `${affinity} requested · ${actual}`,
    ]);
  }
  if (report.affinity && (!report.actualAffinity || report.inherited)) {
    rows.push([
      'Affinity unavailable',
      'Check cpuset delegation and the installed launcher.',
    ]);
  }
  return rows;
}

/** @param {[string,string][]} rows - Display values
 * @param {any} report - Readback
 * @param {any} request - Job snapshot
 * @param {{pending:boolean,legacy?:string}} context - Whether a job has started and any earlier quota */
function addCores(rows, report, request, { pending, legacy }) {
  const cores = report.cores ?? request.cores;
  if (typeof cores === 'number' || report.actualCores) {
    const asked =
      typeof cores === 'number' ? `${cores} requested` : 'No quota requested';
    const missing = report.unlimited ? 'No quota applied' : 'Unverified';
    const actual = report.actualCores
      ? `${report.actualCores} measured`
      : missing;
    rows.push(['CPU cores', pending ? asked : `${asked} · ${actual}`]);
    if (request.cores && report.cores && request.cores > report.cores) {
      rows.push([
        'Node ceiling',
        `${request.cores} reduced to ${report.cores} cores`,
      ]);
    }
  } else if (legacy) {
    rows.push([
      'CPU cores',
      `${Number.parseFloat(legacy) / 100} reported · Unverified`,
    ]);
  }
}

/** @param {any} cpu - Stored project settings
 * @returns {{cpuCores:string,checkCores:string,cpuAffinity:string}} Values for the form */
export const cpuDraft = cpu => ({
  cpuCores: String(cpu?.cores ?? ''),
  checkCores: String(cpu?.checkCores ?? ''),
  cpuAffinity: cpu?.affinity ?? '',
});

/** @param {Record<string,any>} draft - CPU fields
 * @returns {object} Only explicit overrides */
export function cpuBody(draft) {
  const affinity = draft.cpuAffinity?.trim();
  return draft.cpuCores || draft.checkCores || affinity
    ? {
        cpu: {
          ...(draft.cpuCores && { cores: Number(draft.cpuCores) }),
          ...(draft.checkCores && { checkCores: Number(draft.checkCores) }),
          ...(affinity && { affinity }),
        },
      }
    : {};
}
