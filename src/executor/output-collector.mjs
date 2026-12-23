import { StringDecoder } from 'node:string_decoder';

import { newestWindows, observed } from '#providers/usage-windows.mjs';
import { createUsageAccumulator } from '#providers/usage.mjs';

/** @import { ObservedWindow, ProviderEvent } from '#providers/types.d.ts' */
/**
 * @import {
 *   CollectedOutput,
 *   CollectedText,
 *   OutputCollector,
 * } from './types.d.ts'
 */

/**
 * Applies one parsed event to the text collected so far: a tool call starts a
 * new stream of text, a result replaces it. An error counts until the agent
 * reports that it finished normally after all.
 *
 * @param {CollectedText} collected - What has been collected, changed in place
 * @param {ProviderEvent} event - The event
 */
const applyEvent = (collected, event) => {
  collected.sessionId = event.sessionId || collected.sessionId;

  if (event.type === 'text') {
    collected.streamText += event.text ?? '';
    collected.lastText = event.text ?? '';
  } else if (event.type === 'tool') {
    collected.streamText = '';
  } else if (event.type === 'result') {
    collected.resultText = event.text || collected.resultText;
    collected.isError ||= Boolean(event.isError);
    if (event.isError && event.message) {
      collected.lastError = event.message;
    }
    collected.errored = false;
  } else if (event.type === 'error') {
    collected.lastError = event.message ?? 'error';
    collected.errored = true;
  } else if (event.turnCompleted) {
    collected.errored = false;
  }
};

/** @returns {CollectedText} Empty turn */
const newTurn = () => ({
  sessionId: null,
  resultText: null,
  streamText: '',
  lastText: '',
  lastError: null,
  errored: false,
  isError: false,
});
/**
 * Reads an agent's output stream with its provider's parser: usage, session,
 * final text, errors and the usage windows it reported.
 *
 * @param {(line: string) => ProviderEvent | null} parseOutputLine - The
 * provider's line parser
 * @returns {OutputCollector} The collector to feed stdout chunks to
 */
export const createOutputCollector = parseOutputLine => {
  const usage = createUsageAccumulator();
  const collected = newTurn();
  /** @type {ObservedWindow[]} */
  let windows = [];
  const decoder = new StringDecoder('utf8');
  let pending = '';

  /**
   * Parses one line; lines the parser rejects are skipped.
   *
   * @param {string} line - One line of output
   */
  const handleLine = line => {
    let event;
    try {
      event = parseOutputLine(line);
    } catch {
      return;
    }

    if (event) {
      usage.add(event.usage);
      applyEvent(collected, event);
      if (event.windows) {
        windows = newestWindows(windows, observed(event.windows, Date.now()));
      }
    }
  };

  return {
    /**
     * Takes the next chunk of stdout and handles every line it completes.
     *
     * @param {Buffer} chunk - The chunk
     */
    push(chunk) {
      pending += decoder.write(chunk);
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(handleLine);
    },

    /** Handles a last line the agent did not end with a newline. */
    flush() {
      pending += decoder.end();

      if (pending) {
        handleLine(pending);
        pending = '';
      }
    },

    /**
     * Notes an error the wrapper ran into, unless the agent reported one.
     *
     * @param {string} message - The error
     */
    noteError(message) {
      collected.lastError ??= message;
    },

    /** Clear turn output while retaining session and usage. */
    resetTurn() {
      Object.assign(collected, newTurn(), { sessionId: collected.sessionId });
    },

    /** Snapshot of the current turn and cumulative job usage. */
    result() {
      return {
        sessionId: collected.sessionId,
        finalText: (collected.resultText ?? collected.streamText).trim(),
        lastText: collected.lastText.trim(),
        lastError: collected.lastError,
        isError: collected.isError || collected.errored,
        usage: usage.result(),
        windows,
      };
    },
  };
};
