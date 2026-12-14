import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { createPerplexityAdapter } from '../../perplexity/index.mjs';
import { parseOpencodeLine } from '../parser.mjs';

const finish = (/** @type {string} */ id, /** @type {number} */ input) => ({
  type: 'step_finish',
  sessionID: 'ses_1',
  part: {
    id: `p-${id}`,
    messageID: id,
    reason: 'stop',
    cost: 0.01,
    tokens: { input, output: 7, reasoning: 3, cache: { read: 40, write: 4 } },
  },
});

describe('opencode run --format json', () => {
  it('reads text, tools and step usage', () => {
    const { events, usage } = parseStream(parseOpencodeLine, [
      { type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } },
      {
        type: 'tool_use',
        sessionID: 'ses_1',
        part: { tool: 'bash', state: { input: { command: 'ls' } } },
      },
      { type: 'text', sessionID: 'ses_1', part: { text: 'Finished.' } },
      finish('msg_1', 100),
      finish('msg_2', 50),
    ]);
    assert.equal(events[0]?.sessionId, 'ses_1');
    assert.equal(events[1]?.name, 'bash');
    assert.equal(events[2]?.text, 'Finished.');
    assert.equal(usage[0]?.inputTokens, 150);
    assert.equal(usage[0]?.cacheReadTokens, 80);
    assert.equal(usage[0]?.reasoningTokens, 6);
    assert.equal(
      usage[0]?.outputTokens,
      20,
      'output includes reasoning, as for the other providers'
    );
    assert.equal(usage[0]?.costUsd, 0.02);
  });

  it('reads errors', () => {
    const { events } = parseStream(parseOpencodeLine, [
      { type: 'error', error: { name: 'APIError', data: { message: '429' } } },
    ]);
    assert.equal(events[0]?.message, '429');
  });

  it('is also the perplexity parser', () => {
    const { usage } = parseStream(createPerplexityAdapter().parseOutputLine, [
      finish('msg_1', 10),
    ]);
    assert.equal(usage[0]?.inputTokens, 10);
  });
});
