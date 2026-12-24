import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createOutputCollector } from '#executor/output-collector.mjs';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { grokConfigurationError, parseGrokLine } from '../parser.mjs';

/**
 * Parses one `end` event.
 *
 * @param {Record<string, unknown>} fields - The event's fields
 * @returns {ReturnType<typeof parseGrokLine>} The parsed event
 */
const ended = fields =>
  parseGrokLine(JSON.stringify({ type: 'end', sessionId: 'g', ...fields }));

describe('grok streaming-json', () => {
  it('keeps only failed policy denials through end_turn', () => {
    const denial = 'Denied by permission policy: deny rule on edit';
    for (const [status, text, blocked] of [
      ['failed', denial, true],
      [
        'failed',
        `Tool \`run_terminal_command\` was not executed: ${denial}`,
        true,
      ],
      ['failed', 'exit code 1', false],
      ['completed', denial, false],
    ]) {
      const collector = createOutputCollector(parseGrokLine);
      for (const event of [
        {
          type: 'tool_call_update',
          status,
          content: [{ type: 'content', content: { type: 'text', text } }],
        },
        { type: 'end', stopReason: 'end_turn' },
      ]) {
        collector.push(Buffer.from(`${JSON.stringify(event)}\n`));
      }
      const result = collector.result();
      assert.equal(result.isError, blocked);
      assert.equal(
        Boolean(grokConfigurationError('', result.lastError)),
        blocked
      );
    }
  });

  it('recognizes permission errors from stderr or a failed stream', () => {
    const message = 'permission required: Execute `make check` was not run';
    const end = ended({ error: message });
    assert.equal(end?.message, message);
    const denial = grokConfigurationError('', end?.message ?? null);
    assert.match(String(denial), /Execute `make check`/);
    assert.equal(
      grokConfigurationError(`warning\n${message}\nfooter`, null),
      denial
    );
    assert.equal(grokConfigurationError('network failure', null), null);
  });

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
    assert.equal(events[0]?.chunk, true);
    assert.equal(events[3]?.sessionId, 'g-1');
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.model, 'grok-4.7');
    assert.equal(usage[0]?.costUsd, 0.03);
  });

  it('fails a run whose turn did not finish', () => {
    assert.equal(ended({ stopReason: 'end_turn' })?.isError, false);
    assert.equal(ended({ stopReason: 'max_tokens' })?.isError, false);
    assert.equal(ended({})?.isError, false, 'an older build without a reason');
    assert.equal(ended({ stopReason: null })?.isError, false, 'or a null one');
    // Older builds sent PascalCase names.
    assert.equal(ended({ stopReason: 'EndTurn' })?.isError, false);
    assert.equal(ended({ stopReason: 'MaxTokens' })?.isError, false);
    assert.equal(ended({ stopReason: 'MaxTurnRequests' })?.isError, true);
    for (const stopReason of [
      'max_turn_requests',
      'refusal',
      'cancelled',
      'hook_blocked',
      'a_reason_added_later',
    ]) {
      assert.equal(ended({ stopReason })?.isError, true, stopReason);
    }

    assert.equal(
      ended({ stopReason: 'end_turn', error: 'stopped by a hook' })?.isError,
      true,
      'a hook stop carries error'
    );
  });

  it("counts a failed run's spend and the daemon route's turn totals", () => {
    const failed = parseStream(parseGrokLine, [
      {
        type: 'error',
        message: 'model call failed',
        usage: { input_tokens: 50, output_tokens: 5 },
        total_cost_usd: 0.01,
      },
    ]);
    assert.equal(failed.events[0]?.message, 'model call failed');
    assert.equal(failed.usage[0]?.inputTokens, 50);
    assert.equal(failed.usage[0]?.costUsd, 0.01);

    // On the daemon route a response sends zero counts before its tool
    // calls, and the turn its total at the end.
    const zero = { input_tokens: 0, output_tokens: 0 };
    const turn = parseStream(parseGrokLine, [
      { type: 'usage', messageId: 'r1', stopReason: 'tool_use', usage: zero },
      { type: 'usage', messageId: 'r2', stopReason: 'tool_use', usage: zero },
      {
        type: 'usage',
        messageId: 'r3',
        stopReason: 'end_turn',
        usage: { input_tokens: 90, output_tokens: 30 },
      },
    ]);
    assert.equal(turn.usage[0]?.inputTokens, 90);
    assert.equal(turn.usage[0]?.outputTokens, 30);
  });

  it('also parses OpenCode events when grok runs through OpenCode', () => {
    const { events } = parseStream(parseGrokLine, [
      { type: 'text', sessionID: 's', part: { text: 'via opencode' } },
    ]);
    assert.equal(events[0]?.text, 'via opencode');
    assert.equal(events[0]?.chunk, undefined, 'a whole message');
  });
});
