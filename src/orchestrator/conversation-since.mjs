// The console may repeat whatever its conversation has read, so who may watch
// depends on when that conversation began. A resumed one keeps its start.

/** @import { Orchestrator } from './controller.mjs' */

/** @param {...({since?:number}|null|undefined)} records - Conversations whose
 * text the console can show
 * @returns {number|undefined} When the first of them began, none if one of
 * them is not known */
export const oldest = (...records) => {
  const starts = records.map(record => record?.since);
  return starts.length && starts.every(start => Number.isFinite(start))
    ? Math.min(.../** @type {number[]} */ (starts))
    : undefined;
};

/** When the oldest conversation began whose text a console can give. A terminal
 * may also show what turns without one said, while a change of mode waits.
 *
 * @param {Orchestrator|null} controller - That of the console
 * @returns {number|undefined} None if unknown */
export const consoleSince = controller => {
  if (!controller) {
    return;
  }
  const { session } = controller.runtime;
  const turns = controller.headless.console;
  if (session?.mode === 'headless') {
    return turns.since;
  }
  return turns.empty ? session?.since : oldest(session, turns);
};
