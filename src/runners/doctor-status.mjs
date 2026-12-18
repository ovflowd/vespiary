/** @import { DoctorCheck, DoctorStatus, RunnerPool } from './types.d.ts' */

/** What a missing install says when no pool on this node needs it. */
export const NOT_NEEDED = 'only needed to run pools on this node';

/**
 * How much a failed install check matters to the pools that need it: a
 * note when none does, a warning while they are stopped, and a failure once
 * one should run and cannot start.
 *
 * @param {RunnerPool[]} pools - The pools on this node that need the install
 * @returns {DoctorStatus} The status a failed install check gets
 */
export const installNeed = pools => {
  if (pools.length === 0) {
    return 'info';
  }

  return pools.some(pool => pool.desired === 'running') ? 'fail' : 'warn';
};

/**
 * The install checks with each failure graded by what needs the install.
 * Only a missing part depends on the pools: a stale or unsafe one stays at
 * least a warning, and a note keeps its finding and says it is not needed.
 *
 * @param {DoctorCheck[]} checks - The install's checks
 * @param {RunnerPool[]} pools - The pools on this node that need it
 * @returns {DoctorCheck[]} The graded checks
 */
export const gradeInstall = (checks, pools) => {
  const need = installNeed(pools);

  return checks.map(({ stale, ...item }) => {
    if (item.ok || need === 'fail') {
      return item;
    }

    if (stale) {
      return { ...item, ok: true, status: 'warn' };
    }

    return {
      ...item,
      ok: true,
      status: need,
      detail: need === 'info' ? `${item.detail}; ${NOT_NEEDED}` : item.detail,
    };
  });
};

/**
 * A check with its status filled in from whether it passed.
 *
 * @param {DoctorCheck} item - The check
 * @returns {DoctorCheck & { status: DoctorStatus }} The check with a status
 */
export const withStatus = item => ({
  ...item,
  status: item.status ?? (item.ok ? 'ok' : 'fail'),
});
