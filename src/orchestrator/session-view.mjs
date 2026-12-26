import { classifyPane } from './pane-input.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { PaneView, Session } from './types.d.ts' */

/**
 * Captures styled input and classifies it for the running provider.
 * @param {TmuxDriver} driver - Active session driver
 * @param {Session} session - Running provider
 * @returns {Promise<{ hints: PaneHints; text: string; view: PaneView; }>}
 * The capture together with the provider hints used to classify it.
 */
export const captureSessionView = async (driver, session) => {
  const { runtime } = driver;
  const hints = runtime.getProvider(session.provider).paneHints;
  const text = await driver.captureInput(hints);
  const view = classifyPane(text, hints, runtime.clock.now());
  return { hints, text, view };
};
