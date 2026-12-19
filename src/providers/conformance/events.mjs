const usage = { input_tokens: 7, output_tokens: 3 };
const sessionId = 'session-42';

/**
 * @param {string} id - CLI dialect
 * @param {string} [message] - Failure to simulate
 */
export function events(id, message) {
  if (message) {
    switch (id) {
      case 'copilot':
        return [{ type: 'session.error', data: { message } }];
      case 'codex':
        return [{ type: 'turn.failed', error: { message } }];
      default:
        return [{ type: 'error', message, error: { message } }];
    }
  }
  switch (id) {
    case 'claude':
      return [
        { type: 'system', subtype: 'init', session_id: sessionId },
        {
          type: 'result',
          subtype: 'success',
          result: 'OK',
          session_id: sessionId,
          usage,
        },
      ];
    case 'codex':
      return [
        { type: 'thread.started', thread_id: sessionId },
        { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } },
        { type: 'turn.completed', usage },
      ];
    case 'copilot':
      return [
        { type: 'session.start', data: { sessionId } },
        { type: 'assistant.message', data: { content: 'OK' } },
        {
          type: 'result',
          sessionId,
          exitCode: 0,
          usage: { inputTokens: 7, outputTokens: 3 },
        },
      ];
    case 'grok':
      return [
        { type: 'text', data: 'OK' },
        { type: 'end', stopReason: 'end_turn', sessionId, usage },
      ];
    default:
      return [
        { type: 'step_start', sessionID: sessionId },
        { type: 'text', part: { text: 'OK' } },
        { type: 'step_finish', part: { tokens: { input: 7, output: 3 } } },
      ];
  }
}
