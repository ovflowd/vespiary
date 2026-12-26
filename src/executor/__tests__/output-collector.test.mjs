import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createOutputCollector } from '../output-collector.mjs';

/** @import { ProviderEvent } from '#providers/types.d.ts' */

/**
 * Parses test lines that are JSON provider events, and throws on anything else
 * like a strict parser would.
 *
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
const parse = line => (line === 'skip' ? null : JSON.parse(line));

/**
 * @param {object[]} events
 * @returns {Buffer<ArrayBuffer>}
 */
const chunk = (...events) =>
  Buffer.from(events.map(event => `${JSON.stringify(event)}\n`).join(''));

describe('createOutputCollector', () => {
  it('keeps the streamed text since the last tool call when there is no result', () => {
    const collector = createOutputCollector(parse);
    collector.push(
      chunk(
        { type: 'text', text: 'before ' },
        { type: 'tool', name: 'bash' },
        { type: 'text', text: 'after', sessionId: 's-1' }
      )
    );
    collector.flush();
    const result = collector.result();
    assert.equal(result.finalText, 'after');
    assert.equal(result.sessionId, 's-1');
    assert.equal(result.isError, false);
  });

  it('prefers the result text and remembers a reported error', () => {
    const collector = createOutputCollector(parse);
    collector.push(
      chunk(
        { type: 'text', text: 'streamed' },
        { type: 'result', text: ' final ', isError: true }
      )
    );
    assert.equal(collector.result().finalText, 'final');
    assert.equal(collector.result().isError, true);
  });

  it('handles lines split across chunks and a last line without a newline', () => {
    const collector = createOutputCollector(parse);
    const line = JSON.stringify({ type: 'text', text: 'whole' });
    collector.push(Buffer.from(line.slice(0, 10)));
    assert.equal(collector.result().finalText, '');
    collector.push(Buffer.from(line.slice(10)));
    collector.flush();
    assert.equal(collector.result().finalText, 'whole');
  });

  it('skips lines the parser rejects or ignores', () => {
    const collector = createOutputCollector(parse);
    collector.push(Buffer.from('not json\nskip\n'));
    collector.push(chunk({ type: 'error', message: 'agent error' }));
    assert.equal(collector.result().lastError, 'agent error');
  });

  it("keeps the agent's own error over one the wrapper notes", () => {
    const collector = createOutputCollector(parse);
    collector.noteError('disk full');
    assert.equal(collector.result().lastError, 'disk full');
    collector.push(chunk({ type: 'error', message: 'agent error' }));
    collector.noteError('later');
    assert.equal(collector.result().lastError, 'agent error');
  });

  it('fails a run whose error is not followed by a normal end', () => {
    const error = { type: 'error', message: 'overloaded' };
    const end = { type: 'result', text: 'done' };
    const turn = { type: 'usage', turnCompleted: true };
    const step = { type: 'usage', turnCompleted: false };
    for (const [events, expected] of /** @type {const} */ ([
      [[error], true],
      [[error, { type: 'text', text: 'half' }], true],
      [[error, step], true],
      [[end, error], true],
      [[error, { ...end, isError: true }], true],
      [[error, end], false],
      [[error, turn], false],
    ])) {
      const collector = createOutputCollector(parse);
      collector.push(chunk(...events));
      const { isError } = collector.result();
      assert.equal(isError, expected, JSON.stringify(events));
    }
  });

  it('does not blame the agent for an error the wrapper notes', () => {
    const collector = createOutputCollector(parse);
    collector.push(chunk({ type: 'result', text: 'done' }));
    collector.noteError('disk full');
    assert.equal(collector.result().isError, false);
  });

  it('decodes a character split across two chunks', () => {
    const collector = createOutputCollector(parse);
    const bytes = chunk({ type: 'result', text: 'olá 🐝' });
    const split = bytes.indexOf('🐝') + 2;

    collector.push(bytes.subarray(0, split));
    collector.push(bytes.subarray(split));
    collector.flush();

    assert.equal(collector.result().finalText, 'olá 🐝');
  });
});
