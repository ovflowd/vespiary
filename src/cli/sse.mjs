/** @import { SseEvent } from './types.d.ts' */

/**
 * @typedef {object} SseState
 * @property {string[]} data - The `data:` lines of the event being read
 * @property {string} event - Its type
 * @property {string | undefined} id - The last event id seen
 */

/**
 * Splits an SSE line into its field and value.
 *
 * @param {string} line - A non-empty, non-comment line
 * @returns {[string, string]} The field name and its value
 */
const splitField = line => {
  const colon = line.indexOf(':');

  if (colon === -1) {
    return [line, ''];
  }

  return [line.slice(0, colon), line.slice(colon + 1).replace(/^ /, '')];
};

/**
 * Applies one line to the event being read, returning the event a blank line
 * completes.
 *
 * @param {SseState} state - The event being read, changed in place
 * @param {string} line - The line, without its line break
 * @returns {SseEvent | null} The completed event, if any
 */
const readLine = (state, line) => {
  if (line === '') {
    const complete =
      state.data.length > 0
        ? { event: state.event, id: state.id, data: state.data.join('\n') }
        : null;

    state.data = [];
    state.event = 'message';

    return complete;
  }

  if (line.startsWith(':')) {
    return null;
  }

  const [field, value] = splitField(line);

  if (field === 'data') {
    state.data.push(value);
  } else if (field === 'event') {
    state.event = value;
  } else if (field === 'id') {
    state.id = value;
  }

  return null;
};

/**
 * Parses a `text/event-stream` body into events.
 *
 * @param {ReadableStream<Uint8Array>} body - The response body
 * @yields {SseEvent} Each complete event
 * @returns {AsyncGenerator<SseEvent>} The events, until the body ends
 */
export async function* parseSse(body) {
  const decoder = new TextDecoder();
  /** @type {SseState} */
  const state = { data: [], event: 'message', id: undefined };
  let buffer = '';

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    const lines = buffer.split('\n');

    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const event = readLine(state, line.replace(/\r$/, ''));

      if (event) {
        yield event;
      }
    }
  }
}
