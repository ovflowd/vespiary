import { conflict } from '#core/errors.mjs';

import { adminLine, nudgeLine } from './messages.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { TmuxDriver } from './tmux-driver.mjs' */

/** Deliver an owner's nudge or queue it behind a headless turn.
 * @param {TmuxDriver} tmux - Interactive driver
 * @param {HeadlessDriver} headless - Headless driver
 * @param {{ by: string, text?: string }} options - Owner's optional message
 */
export const manualWake = async (tmux, headless, { by, text }) => {
  const { runtime } = tmux;
  const pending = await runtime.gatherPending();
  const line = nudgeLine({ by, text }, pending);
  if (runtime.session?.mode === 'headless') {
    if (!headless.startTurn(line, 'manual', [], pending.requests)) {
      headless.wake(
        text
          ? adminLine(by, text)
          : 'Manual nudge from Vespiary. Check your pending work, then update the board.'
      );
    }
    return;
  }
  const alive = await tmux.tmux.hasSession();
  if (!alive) {
    throw conflict('the orchestrator session is not running');
  }
  const typed = await tmux.typeLine(line, pending.requests);
  if (typed !== 'sent') {
    throw conflict(
      typed === 'uncertain'
        ? 'Delivery uncertain. Check the orchestrator pane before retrying.'
        : 'the prompt is busy or nonempty, a dialog is open, or a sign-in or setup screen is visible (vespiary orchestrator attach)'
    );
  }
  runtime.guard.lastNudgeAt = runtime.clock.now();
};
