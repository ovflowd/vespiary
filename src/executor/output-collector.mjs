/** @import { UsageEntry } from '#providers/types.d.ts' */

import { newestWindows, observed } from '#providers/usage-windows.mjs';
import { createUsageAccumulator } from '#providers/usage.mjs';

/** @import { MaskedLog } from '#core/masked-log.mjs' */
/** @import { ObservedWindow, ProviderEvent } from '#providers/types.d.ts' */
/**
 * @import {
 *   CollectedOutput,
 *   CollectedText,
 *   OutputCollector,
 * } from './types.d.ts'
 */

const LINE_BREAK = 0x0a;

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
 * Cuts output into lines. It stays bytes, so the log can store what came.
 *
 * @param {(line: Buffer) => void} take - Gets each line with its line break
 * @returns {{ push(chunk: Buffer): void; flush(): void; }}
 * Push and flush handlers that preserve the original output bytes.
 */
const createLineSplitter = take => {
  /** @type {Buffer[]} */
  let pending = [];
  /** @param {Buffer} end - The end of a line */
  const finish = end => {
    const line = pending.length ? Buffer.concat([...pending, end]) : end;
    pending = [];
    take(line);
  };

  return {
    /** @param {Buffer} chunk - Output, cut anywhere */
    push(chunk) {
      let from = 0;
      let end = chunk.indexOf(LINE_BREAK);
      while (end !== -1) {
        finish(chunk.subarray(from, end + 1));
        from = end + 1;
        end = chunk.indexOf(LINE_BREAK, from);
      }
      if (from < chunk.length) {
        pending.push(chunk.subarray(from));
      }
    },
    /** Passes on a last line without a line break. */
    flush() {
      if (pending.length) {
        finish(Buffer.alloc(0));
      }
    },
  };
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
  let usage = createUsageAccumulator();
  const collected = newTurn();
  /** @type {ObservedWindow[]} */
  let windows = [];
  /** @type {string | undefined} */
  let adapterFallback;
  /** @type {MaskedLog | undefined} */
  let output;

  const lines = createLineSplitter(line => {
    const length = line.at(-1) === LINE_BREAK ? line.length - 1 : line.length;
    const event = parseEvent(parseOutputLine, line.toString('utf8', 0, length));
    if (event?.type === 'text' || event?.type === 'thought') {
      output?.addPiece(line, event.text ?? '', event.type);
    } else {
      output?.add(line);
    }

    if (event) {
      // Kept for the job, whichever of its turns fell back.
      if (event.type === 'fallback') {
        adapterFallback = event.message;
      }
      usage.add(event.usage);
      applyEvent(collected, event);
      if (event.windows) {
        windows = newestWindows(windows, observed(event.windows, Date.now()));
      }
    }
  });

  return {
    /**
     * Takes the next chunk of stdout and handles every line it completes.
     *
     * @param {Buffer} chunk - The chunk
     * @param {MaskedLog} [log] - Where the lines go
     */
    push(chunk, log) {
      output = log;
      lines.push(chunk);
      log?.send();
    },

    /**
     * Handles a last line the agent did not end with a newline.
     *
     * @param {MaskedLog} [log] - Where it goes
     */
    flush(log) {
      output = log;
      lines.flush();
      log?.flush();
    },

    /**
     * Notes an error the wrapper ran into, unless the agent reported one.
     *
     * @param {string} message - The error
     */
    noteError(message) {
      collected.lastError ??= message;
    },

    /** Keep the original prose with a corrected terminal block.
     * @param {string} text - Combined report */
    setReport(text) {
      collected.resultText = text;
    },

    /** Clear turn output while retaining the session.
     * @param {boolean} [separate] - Count fallback usage separately */
    resetTurn(separate = false) {
      usage = separate ? createUsageAccumulator() : usage;
      Object.assign(collected, newTurn(), { sessionId: collected.sessionId });
    },

    /**
     * Snapshot of the current turn and cumulative job usage.
     * @returns {CollectedOutput}
     * Final text prefers the provider's result over its streamed fallback.
     */
    result() {
      return {
        ...(adapterFallback !== undefined && { adapterFallback }),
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

/** Ignore lines the provider parser rejects.
 * @param {(line: string) => ProviderEvent | null} parse - Provider parser
 * @param {string} line - One line of output
 * @returns {ProviderEvent|null} Parsed event
 */
function parseEvent(parse, line) {
  try {
    return parse(line);
  } catch {
    return null;
  }
}
