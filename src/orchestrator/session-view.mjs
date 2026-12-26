import { classifyPane } from './pane-input.mjs';

/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { Session } from './types.d.ts' */

/**
 * Captures styled input and classifies it for the running provider.
 * @param {TmuxDriver} driver - Active session driver
 * @param {Session} session - Running provider
 */
export const captureSessionView = async (driver, session) => {
  const { runtime } = driver;
  const hints = runtime.getProvider(session.provider).paneHints;
  const text = await driver.captureInput(hints);
  const view = classifyPane(text, hints, runtime.clock.now());
  return { hints, text, view };
};
