import { releaseMessage, reserveMessage } from '../message-queue.mjs';
import { watchManualSubmit } from './receipt.mjs';

/** @import { Wake } from '../types.d.ts' */
/** @import { Reader } from './input.mjs' */

/**
 * @param {Reader} pane - Terminal
 * @param {Wake} wake - Message to track
 * @returns {Promise<boolean>} Whether delivery may begin
 */
const mayType = async ({ runtime }, wake) => {
  const verified = await runtime.maySend('typing into the orchestrator');
  if (!verified) {
    return false;
  }
  const valid = await wake.valid?.();
  if (valid === false) {
    return false;
  }
  return wake.messageKey ? reserveMessage(runtime, wake.messageKey) : true;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {Wake} wake - Message to track
 * @param {boolean} paste - Whether to use the paste buffer
 * @returns {Promise<string|null>} Last capture before a terminal write, if attempted
 */
export const writeInput = async (pane, text, wake, paste) => {
  const { runtime, tmux, driver, capture, idle, leading } = pane;
  const verified = await mayType(pane, wake);
  if (!verified) {
    return null;
  }
  let started = false;
  let before;
  try {
    before = await capture();
    if (!idle(before) || !leading()) {
      return null;
    }
    driver.lateReceipt = null;
    driver.croppedReply = null;
    if (wake.messageKey) {
      watchManualSubmit(pane, { before, text, chip: '' }, wake);
    }
    started = true;
    if (paste) {
      await tmux.pasteText(text, {
        leading,
        /** Only the client can tell whether a failed paste reached the pane. */
        onSkipped() {
          started = false;
        },
      });
      if (!leading()) {
        return null;
      }
    } else {
      await tmux.sendLine(text);
    }
  } finally {
    if (!started && wake.messageKey) {
      driver.lateReceipt = null;
      await releaseMessage(runtime, wake.messageKey);
    }
  }
  return before;
};
