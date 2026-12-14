import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { parseCodexLine } from '../parser.mjs';

describe('codex exec --json', () => {
  it('reads the thread, messages, commands and per-turn usage with cached input split out', () => {
    const { events, usage } = parseStream(parseCodexLine, [
      { type: 'thread.started', thread_id: 't-1' },
      { type: 'turn.started' },
      {
        type: 'item.completed',
        item: {
          id: 'i0',
          type: 'command_execution',
          command: 'ls',
          exit_code: 0,
        },
      },
      {
        type: 'item.completed',
        item: { id: 'i1', type: 'agent_message', text: 'All done.' },
      },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 600,
          output_tokens: 50,
          reasoning_output_tokens: 20,
        },
      },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 500,
          cached_input_tokens: 0,
          output_tokens: 10,
          reasoning_output_tokens: 0,
        },
      },
    ]);
    assert.equal(events[0]?.sessionId, 't-1');
    assert.equal(events.find(event => event.type === 'tool')?.name, 'shell');
    assert.equal(
      events.find(event => event.type === 'text')?.text,
      'All done.'
    );
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.inputTokens, 900);
    assert.equal(usage[0]?.cacheReadTokens, 600);
    assert.equal(usage[0]?.outputTokens, 60);
    assert.equal(usage[0]?.reasoningTokens, 20);
  });

  it('reports failed turns as errors', () => {
    const { events } = parseStream(parseCodexLine, [
      { type: 'turn.failed', error: { message: 'usage limit reached' } },
    ]);
    assert.deepEqual(events[0], {
      type: 'error',
      message: 'usage limit reached',
    });
  });

  it('keeps warnings, reroutes and stream retries as notices: the turn goes on', () => {
    const { events } = parseStream(parseCodexLine, [
      {
        type: 'item.completed',
        item: {
          type: 'error',
          message: '`features.x` is deprecated',
          severity: 'warning',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'error',
          message: 'model rerouted: gpt-5.5 -> gpt-5.5-mini',
        },
      },
      { type: 'error', message: 'Reconnecting... 1/5' },
    ]);
    assert.deepEqual(
      events.map(event => event.type),
      ['notice', 'notice', 'notice']
    );
    assert.equal(events[2]?.message, 'Reconnecting... 1/5');
  });
});
