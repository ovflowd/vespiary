import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { parseGrokLine } from '../parser.mjs';

describe('grok streaming-json', () => {
  it("reads Grok Build's text, tools, usage and end events", () => {
    const { events, usage } = parseStream(parseGrokLine, [
      { type: 'text', data: 'Checking.' },
      {
        type: 'tool_call',
        toolName: 'run_terminal_cmd',
        rawInput: { command: 'ls' },
      },
      {
        type: 'usage',
        messageId: 'm1',
        usage: {
          input_tokens: 80,
          output_tokens: 12,
          cache_read_input_tokens: 400,
          reasoning_tokens: 9,
        },
      },
      {
        type: 'end',
        stopReason: 'end_turn',
        sessionId: 'g-1',
        total_cost_usd: 0.03,
        modelUsage: {
          'grok-4.7': {
            inputTokens: 80,
            outputTokens: 12,
            cacheReadInputTokens: 400,
            costUSD: 0.03,
          },
        },
      },
    ]);
    assert.deepEqual(
      events.map(event => event.type),
      ['text', 'tool', 'usage', 'result']
    );
    assert.equal(events[3]?.sessionId, 'g-1');
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.model, 'grok-4.7');
    assert.equal(usage[0]?.costUsd, 0.03);
  });

  it('also parses OpenCode events when grok runs through OpenCode', () => {
    const { events } = parseStream(parseGrokLine, [
      { type: 'text', sessionID: 's', part: { text: 'via opencode' } },
    ]);
    assert.equal(events[0]?.text, 'via opencode');
  });
});
