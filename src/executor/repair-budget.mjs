import { conflict } from '#core/errors.mjs';

/** @import { ReplayReport } from './conflict-hunks.mjs' */

export const MAX_HUNKS = 64;
const MAX_REPORT = 60000;

/** @param {ReplayReport} report - Cumulative evidence across replayed commits */
export function checkBudget(report) {
  const size = JSON.stringify(report).length;
  const count = report.hunks.length;
  if (size > MAX_REPORT || count > MAX_HUNKS) {
    const files = new Set(report.files).size;
    throw conflict(
      `Conflict exceeds repair budget (${count}/${MAX_HUNKS} hunks, ${size}/${MAX_REPORT} JSON characters, ${files} file${files === 1 ? '' : 's'}). Split the change or resolve it in a fix job.`
    );
  }
}
