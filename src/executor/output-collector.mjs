import { StringDecoder } from 'node:string_decoder';

import { scrubText } from '#core/scrub.mjs';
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
 * new stream of text, a result replaces it.
 *
 * @param {CollectedText} collected - What has been collected, changed in place
 * @param {ProviderEvent} event - The event
 */
const applyEvent = (collected, event) => {
  collected.sessionId = event.sessionId || collected.sessionId;

  if (event.type === 'text') {
    collected.streamText += event.text ?? '';
  } else if (event.type === 'tool') {
    collected.streamText = '';
  } else if (event.type === 'result') {
    collected.resultText = event.text || collected.resultText;
    collected.isError ||= Boolean(event.isError);
    if (event.isError && event.message) {
      collected.lastError = scrubText(event.message, Infinity);
    }
  } else if (event.type === 'error') {
    collected.isError ||= Boolean(event.isError);
    collected.lastError = scrubText(event.message ?? 'error', Infinity);
  }
};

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
  /** @type {CollectedText} */
  const collected = {
    sessionId: null,
    resultText: null,
    streamText: '',
    lastError: null,
    isError: false,
  };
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

    /**
     * What the output held.
     *
     * @returns {CollectedOutput} The session, final text, last error, usage
     * and usage windows
     */
    result() {
      return {
        sessionId: collected.sessionId,
        finalText: (collected.resultText ?? collected.streamText).trim(),
        lastError: collected.lastError,
        isError: collected.isError,
        usage: usage.result(),
        windows,
      };
    },
  };
};
