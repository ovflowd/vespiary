import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { parseClaudeLine } from '../parser.mjs';

const assistant = (/** @type {string} */ id, /** @type {any[]} */ content) => ({
  type: 'assistant',
  message: {
    id,
    model: 'claude-sonnet-5',
    content,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20,
    },
  },
});

describe('claude stream-json', () => {
  it('reads session, text, tools and the result', () => {
    const { events } = parseStream(parseClaudeLine, [
      {
        type: 'system',
        subtype: 'init',
        session_id: 's-1',
        model: 'claude-sonnet-5',
      },
      assistant('m1', [{ type: 'text', text: 'Looking.' }]),
      assistant('m1', [
        { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
      ]),
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done.',
        session_id: 's-1',
      },
    ]);
    assert.deepEqual(
      events.map(event => event.type),
      ['session', 'text', 'tool', 'result']
    );
    assert.equal(events[0]?.sessionId, 's-1');
    assert.equal(events[2]?.name, 'Bash');
    assert.equal(events[3]?.text, 'Done.');
    assert.equal(events[3]?.isError, false);
  });

  it("counts a message's usage once even when it is repeated per content block", () => {
    const { usage } = parseStream(parseClaudeLine, [
      assistant('m1', [{ type: 'text', text: 'a' }]),
      assistant('m1', [{ type: 'tool_use', name: 'Read', input: {} }]),
      assistant('m2', [{ type: 'text', text: 'b' }]),
    ]);
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.model, 'claude-sonnet-5');
    assert.equal(usage[0]?.inputTokens, 20);
    assert.equal(usage[0]?.outputTokens, 10);
    assert.equal(usage[0]?.cacheReadTokens, 200);
    assert.equal(usage[0]?.cacheWriteTokens, 40);
  });

  it("lets the result's per-model totals replace the partials", () => {
    const { usage } = parseStream(parseClaudeLine, [
      assistant('m1', [{ type: 'text', text: 'a' }]),
      {
        type: 'result',
        subtype: 'success',
        result: 'ok',
        total_cost_usd: 0.5,
        modelUsage: {
          'claude-sonnet-5': {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadInputTokens: 50,
            cacheCreationInputTokens: 5,
            costUSD: 0.4,
          },
          'claude-haiku-5': {
            inputTokens: 300,
            outputTokens: 30,
            costUSD: 0.1,
          },
        },
      },
    ]);
    assert.deepEqual(
      usage.map(entry => [
        entry.model,
        entry.inputTokens,
        entry.outputTokens,
        entry.costUsd,
      ]),
      [
        ['claude-sonnet-5', 1000, 200, 0.4],
        ['claude-haiku-5', 300, 30, 0.1],
      ]
    );
  });

  it('marks error results', () => {
    const { events } = parseStream(parseClaudeLine, [
      {
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        result: '',
      },
    ]);
    assert.equal(events[0]?.isError, true);
  });

  it('ignores lines that are not JSON', () => {
    assert.equal(parseClaudeLine('not json'), null);
    assert.equal(parseClaudeLine(''), null);
  });
});
