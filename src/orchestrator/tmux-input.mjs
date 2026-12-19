import { conflict } from '#core/errors.mjs';

import { MAX_TYPED_LINE, PANE_LINES } from './constants.mjs';
import { markTyped } from './guard.mjs';
import { validatePane } from './pane-identity.mjs';
import { blocksTyping, paneSignature } from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { classifyPane } from './pane.mjs' */

/**
 * Types a message and presses Enter, unless a dialog or a sign-in or
 * first-run screen is (or becomes) visible: a keypress could answer it. A
 * short single line is typed; longer or multi-line text is pasted whole, so
 * newlines don't press Enter early and nothing is cut.
 *
 * @param {TmuxDriver} driver - Session receiving input
 * @param {string} text - The message
 * @param {(text:string) => ReturnType<typeof classifyPane>} classify - Provider screen checks
 * @returns {Promise<boolean>} True when it was sent
 */
export const typeLine = async (driver, text, classify) => {
  const alive = await validatePane(driver);
  if (!alive) {
    return false;
  }
  const before = await driver.tmux.capture({ lines: PANE_LINES });
  if (blocksTyping(classify(before))) {
    return false;
  }

  const leading = await driver.runtime.stillLeader(
    'typing into the orchestrator'
  );
  if (!leading) {
    return false;
  }

  const clearable = await validatePane(driver);
  if (!clearable) {
    return false;
  }
  await driver.tmux.sendKeys('C-u');
  const writable = await validatePane(driver);
  if (!writable) {
    return false;
  }
  if (text.includes('\n') || text.length > MAX_TYPED_LINE) {
    await driver.tmux.pasteText(text);
  } else {
    await driver.tmux.sendLiteral(text);
  }

  await driver.sleep(driver.typeDelayMs);
  const typed = await driver.tmux.capture({ lines: PANE_LINES });
  const submittable = await validatePane(driver);
  if (!submittable) {
    return false;
  }
  if (blocksTyping(classify(typed))) {
    // The typed text itself can read as a screen (a pasted sign-in menu
    // hides the prompt), and left in the input box it would block every
    // later try, so clear it; C-u only edits a line, it answers nothing.
    await driver.tmux.sendKeys('C-u');

    return false;
  }

  await driver.tmux.sendKeys('Enter');
  await driver.sleep(driver.typeDelayMs);
  const after = await driver.tmux
    .capture({ lines: PANE_LINES })
    .catch(() => null);
  driver.runtime.guard = markTyped(
    driver.runtime.guard,
    after === null ? null : paneSignature(after)
  );

  return true;
};

/**
 * @param {TmuxDriver} driver - Session driver
 * @param {string} line - Admin input
 */
export const typeNudge = async (driver, line) => {
  const { runtime, tmux } = driver;
  await runtime.serial(async () => {
    const alive = await tmux.hasSession();
    if (!alive && !runtime.identityMismatch) {
      throw conflict('the orchestrator session is not running');
    }
    const settings = await runtime.orchestratorSettings();
    const sent = await driver.typeLine(line);
    if (runtime.identityMismatch) {
      const key = `pendingLines:${settings.provider}`;
      const lines = await runtime.kvGet(key);
      await runtime.services.kv.set(runtime.kv, key, [...(lines ?? []), line], {
        encrypt: true,
      });
      throw conflict(
        'orchestrator pane identity mismatch, message queued until restart'
      );
    }
    if (!sent) {
      throw conflict(
        "a dialog is open in the orchestrator's session, or a sign-in or setup screen; answer it first (vespiary orchestrator attach)"
      );
    }
  });
};

/**
 * Retry one held message when its provider is ready again.
 * @param {TmuxDriver} driver - Session driver
 * @param {string} provider - Running provider
 * @param {ReturnType<typeof classifyPane>} view - Current screen
 */
export const deliverPending = async (driver, provider, view) => {
  if (!view.ready || view.busy) {
    return false;
  }
  const { runtime } = driver;
  const key = `pendingLines:${provider}`;
  const lines = await runtime.kvGet(key);
  if (!lines?.length) {
    return false;
  }
  const typed = await driver.typeLine(lines[0]);
  if (typed) {
    await runtime.services.kv.set(runtime.kv, key, lines.slice(1), {
      encrypt: true,
    });
  }
  return true;
};
