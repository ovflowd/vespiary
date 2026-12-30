/**
 * What a provider's CLI prints for the same run, once done and once failed.
 *
 * @typedef {object} ProviderStreams
 * @property {object[]} done - Replies `REPLY` in session `SESSION_ID`, for 7
 * tokens in and 3 out
 * @property {object[]} failed - Ends in `FAILURE`
 */

export const SESSION_ID = 'session-42';
export const REPLY = 'Both halves of this sentence arrive as one.';
export const FAILURE = 'the model is overloaded';

const USAGE = { input_tokens: 7, output_tokens: 3 };

/** @type {ProviderStreams} */
const OPENCODE = {
  done: [
    { type: 'step_start', sessionID: SESSION_ID },
    { type: 'text', part: { text: REPLY } },
    {
      type: 'step_finish',
      part: { reason: 'stop', tokens: { input: 7, output: 3 } },
    },
  ],
  failed: [
    { type: 'step_start', sessionID: SESSION_ID },
    { type: 'error', error: { name: 'APIError', data: { message: FAILURE } } },
  ],
};

/**
 * The streams of every provider, by id. A provider added without its own has
 * to fail the registry test, so there is no fallback.
 *
 * @type {Record<string, ProviderStreams | undefined>}
 */
export const STREAMS = {
  claude: {
    done: [
      { type: 'system', subtype: 'init', session_id: SESSION_ID },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'text', text: REPLY }],
          usage: USAGE,
        },
      },
      {
        type: 'result',
        subtype: 'success',
        result: REPLY,
        session_id: SESSION_ID,
        usage: USAGE,
      },
    ],
    failed: [
      { type: 'system', subtype: 'init', session_id: SESSION_ID },
      {
        type: 'result',
        is_error: true,
        result: FAILURE,
        session_id: SESSION_ID,
      },
    ],
  },
  codex: {
    done: [
      { type: 'thread.started', thread_id: SESSION_ID },
      { type: 'item.completed', item: { type: 'agent_message', text: REPLY } },
      { type: 'turn.completed', usage: USAGE },
    ],
    failed: [
      { type: 'thread.started', thread_id: SESSION_ID },
      { type: 'turn.failed', error: { message: FAILURE } },
    ],
  },
  opencode: OPENCODE,
  grok: {
    done: [
      { type: 'text', data: REPLY.slice(0, 7) },
      { type: 'text', data: REPLY.slice(7) },
      {
        type: 'end',
        stopReason: 'end_turn',
        sessionId: SESSION_ID,
        usage: USAGE,
      },
    ],
    failed: [{ type: 'error', message: FAILURE }],
  },
  copilot: {
    done: [
      { type: 'session.start', data: { sessionId: SESSION_ID } },
      { type: 'assistant.message', data: { content: REPLY } },
      {
        type: 'assistant.usage',
        id: 'e1',
        data: { inputTokens: 7, outputTokens: 3 },
      },
      { type: 'result', sessionId: SESSION_ID, exitCode: 0 },
    ],
    failed: [
      { type: 'session.start', data: { sessionId: SESSION_ID } },
      { type: 'session.error', data: { message: FAILURE } },
      { type: 'result', sessionId: SESSION_ID, exitCode: 1 },
    ],
  },
  perplexity: OPENCODE,
  ollama: OPENCODE,
  mlx: OPENCODE,
};
