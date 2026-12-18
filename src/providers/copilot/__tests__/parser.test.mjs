import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseStream } from '../../__tests__/fixtures/stream.mjs';
import { parseCopilotLine } from '../parser.mjs';

/**
 * A session event as `--output-format json` prints it.
 *
 * @param {string} type - The event type
 * @param {Record<string, unknown>} data - Its payload
 * @param {Record<string, unknown>} [extra] - Envelope fields
 * @returns {Record<string, unknown>} The event
 */
const event = (type, data, extra = {}) => ({
  id: 'e-1',
  timestamp: '2026-12-18T10:00:00.000Z',
  parentId: null,
  type,
  data,
  ...extra,
});

describe('copilot --output-format json', () => {
  it("reads the session, the main agent's text and tools, and the result", () => {
    const { events, usage } = parseStream(parseCopilotLine, [
      'GitHub Copilot CLI banner',
      event('session.start', { sessionId: 's-1', copilotVersion: '1.0.128' }),
      event('assistant.turn_start', { turnId: '0' }),
      event('assistant.message', {
        messageId: 'm-1',
        content: 'Looking at the tests.',
        toolRequests: [{ toolCallId: 't-1', name: 'bash' }],
      }),
      event('tool.execution_start', {
        toolCallId: 't-1',
        toolName: 'bash',
        arguments: { command: 'npm test' },
      }),
      event('tool.execution_complete', { toolCallId: 't-1', success: true }),
      event('assistant.message', { messageId: 'm-2', content: 'All green.' }),
      {
        type: 'result',
        timestamp: '2026-12-18T10:01:00.000Z',
        sessionId: 's-1',
        exitCode: 0,
        usage: { premiumRequests: 1, totalApiDurationMs: 900 },
      },
    ]);
    assert.deepEqual(events, [
      { type: 'session', sessionId: 's-1' },
      { type: 'text', text: 'Looking at the tests.' },
      { type: 'tool', name: 'bash', input: { command: 'npm test' } },
      { type: 'text', text: 'All green.' },
      { type: 'result', isError: false, sessionId: 's-1' },
    ]);
    assert.deepEqual(usage, []);
  });

  it("skips sub-agents' messages and tools and empty messages", () => {
    const { events } = parseStream(parseCopilotLine, [
      event('assistant.message', { content: 'sub' }, { agentId: 'a-1' }),
      event('assistant.message', { content: 'sub', parentToolCallId: 't-9' }),
      event('tool.execution_start', { toolName: 'view' }, { agentId: 'a-1' }),
      event('assistant.message', { content: '', toolRequests: [] }),
    ]);
    assert.deepEqual(events, []);
  });

  it('reports session errors, warnings and a failed exit', () => {
    const { events } = parseStream(parseCopilotLine, [
      event('session.warning', {
        warningType: 'mcp',
        message: 'could not start MCP server x',
      }),
      event('session.error', {
        errorType: 'quota',
        message: 'You have reached your premium request limit',
      }),
      { type: 'result', sessionId: 's-2', exitCode: 1 },
    ]);
    assert.deepEqual(events, [
      { type: 'notice', message: 'could not start MCP server x' },
      {
        type: 'error',
        message: 'You have reached your premium request limit',
      },
      { type: 'result', isError: true, sessionId: 's-2' },
    ]);
  });

  it('counts a result without an exit code as a success', () => {
    const parsed = parseCopilotLine('{"type":"result","sessionId":"s-3"}');
    assert.deepEqual(parsed, {
      type: 'result',
      isError: false,
      sessionId: 's-3',
    });
  });

  it('ignores lines that are not events', () => {
    assert.equal(parseCopilotLine('[1, 2]'), null);
    assert.equal(parseCopilotLine('{"type":"session.start","data":{}}'), null);
    assert.equal(parseCopilotLine('not json'), null);
  });
});
