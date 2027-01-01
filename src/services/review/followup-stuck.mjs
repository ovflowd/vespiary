/** Follow-ups that used up their tries: say so once, with what was tried. */

import { cutText } from '#core/text.mjs';
import { fromJson } from '#store/columns.mjs';

import { WORK_TRIES } from '../constants.mjs';
import { KNOWN_CHECK } from './followup-rules.mjs';

/** @import {ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @typedef {{row:Row,reported:string}} Stuck A record, and what its last try said */

/** Records one message names. The rest only adds to the number. */
const NAMED = 5;

/** A known check failure is not on the list Vespiary fixes by itself.
 * @param {Row} row - Record before the change
 * @param {unknown} tries - Its new count, if it changes
 * @returns {boolean} Whether this change used up the last try */
export const usedUp = (row, tries) =>
  row.reason !== KNOWN_CHECK &&
  Number(row.tries) < WORK_TRIES &&
  Number(tries) >= WORK_TRIES;

/** @param {ServiceDeps} deps - Services
 * @param {Stuck} stuck - Record and last report
 * @returns {Promise<string>} Its lines, without quoting a private report */
async function lines({ store }, { row, reported }) {
  const jobs = await store.all(
    `SELECT target FROM audit WHERE action='followup.queue' AND CAST(data AS TEXT) LIKE ?
     ORDER BY at, id`,
    [`%"${row.id}"%`]
  );
  const tried = jobs.length
    ? ` Tried in ${jobs.map(job => job.target).join(', ')}.`
    : '';
  if (row.private_context) {
    return `- A private follow-up.${tried}`;
  }
  const { location, suggestion } = /** @type {Finding} */ (
    fromJson(row.finding, {})
  );
  const said = reported ? ` Last: ${cutText(reported, 200)}` : '';
  return `- ${location.file}: ${cutText(suggestion, 200)}${tried}${said}`;
}

/** One message for each project.
 * @param {ServiceDeps} deps - Transaction
 * @param {Stuck[]} stuck - Records that just used up their tries */
export async function tellStuck(deps, stuck) {
  const projects = Map.groupBy(stuck, item => String(item.row.project_id));
  for (const [projectId, items] of projects) {
    const named = [];
    for (const item of items.slice(0, NAMED)) {
      const line = await lines(deps, item);
      named.push(line);
    }
    const rest = items.length - named.length;
    await deps.tx.append(
      'alert',
      { kind: 'followups', id: String(items[0].row.id) },
      {
        kind: 'followups.stuck',
        level: 'warn',
        projectId,
        alertTitle: 'Vespiary stopped trying to fix a follow-up',
        text: [
          `Tried ${WORK_TRIES} times and still there, so Vespiary stops:`,
          ...named,
          rest > 0 && `- and ${rest} more`,
          'Open Follow-ups to fix one with a note of your own, or dismiss it.',
        ]
          .filter(Boolean)
          .join('\n'),
      }
    );
  }
}
