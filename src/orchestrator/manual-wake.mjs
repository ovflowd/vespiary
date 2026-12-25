import { adminLine, nudgeLine } from './messages.mjs';
import { typeNudge } from './tmux/input.mjs';
import { queueMessage } from './wake-events.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */

/** Deliver an owner's nudge or queue it behind a headless turn.
 * @param {TmuxDriver} tmux - Interactive driver
 * @param {HeadlessDriver} headless - Headless driver
 * @param {{ by: string, text?: string }} options - Owner's optional message
 */
export const manualWake = async (tmux, headless, { by, text }) => {
  const { runtime } = tmux;
  const pending = await runtime.gatherPending();
  const line = nudgeLine({ by, text }, pending);
  const reason = text ? 'message' : 'manual';
  if (runtime.session?.mode === 'headless') {
    await queueMessage(runtime, {
      line: text ? adminLine(by, text) : line,
      by,
      reason,
    });
    headless.wake();
    return;
  }
  await typeNudge(tmux, line, pending.requests, async () => {
    runtime.guard.lastNudgeAt = runtime.clock.now();
    await runtime.logNudge({ reason, by });
  });
};
