import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { paneLines } from '../../../lib/pane-lines.mjs';
import {
  atEnd,
  terminalRows,
  screenRows,
  cellWidth,
  MAX_COLUMNS,
  MIN_COLUMNS,
  PIN_SLACK_PX,
  terminalColumns,
} from '../../../lib/terminal.mjs';

describe('orchestrator pane view', () => {
  it('restores joined tmux rows across colour and wide cell boundaries', () => {
    const rows = screenRows(terminalRows(['ab\x1b[32m界xyz', '']), 4);
    assert.deepEqual(
      rows.map(row => row.runs.map(run => run.text).join('')),
      ['ab界', 'xyz', '']
    );
    assert.equal(rows[1]?.runs[0]?.ink.fg, rows[0]?.runs[1]?.ink.fg);
  });
  it('sizes the view for the widest line, counting box-drawing rules once per glyph', () => {
    const rule = '─'.repeat(120);
    assert.equal(terminalColumns(`short\n${rule}\n> `), 120);
    assert.equal(terminalColumns(`${'x'.repeat(100)}     `), 100);
  });

  it('keeps the column count between its floor and ceiling', () => {
    assert.equal(terminalColumns(''), MIN_COLUMNS);
    assert.equal(terminalColumns('one line'), MIN_COLUMNS);
    assert.equal(terminalColumns('x'.repeat(1000)), MAX_COLUMNS);
  });

  it('follows the end only while the user has not scrolled up', () => {
    const box = { scrollHeight: 1000, clientHeight: 400 };
    assert.equal(atEnd({ ...box, scrollTop: 600 }), true);
    assert.equal(atEnd({ ...box, scrollTop: 600 - PIN_SLACK_PX }), true);
    assert.equal(atEnd({ ...box, scrollTop: 500 }), false);
    assert.equal(
      atEnd({ scrollHeight: 300, clientHeight: 400, scrollTop: 0 }),
      true
    );
  });
});

it('counts graphemes and wide cells without SGR or surrogate inflation', () => {
  assert.equal(cellWidth('╭─✻e\u0301界👩‍💻'), 8);
  assert.equal(terminalColumns(`\x1b[32m${'界'.repeat(68)}\x1b[0m`), 136);
});
it('carries colour through a delta and resets emphasis and true colour', () => {
  const prefix = terminalRows(['\x1b[1;2;4;38;5;196m✻']);
  const rows = terminalRows(['working\x1b[0;48;2;1;2;3m!\x1b[m'], prefix);
  assert.deepEqual(rows[1].runs, [
    {
      text: 'working',
      ink: { bold: true, dim: true, underline: true, fg: 'rgb(255 0 0)' },
    },
    { text: '!', ink: { bg: 'rgb(1 2 3)' } },
  ]);
  assert.deepEqual(rows[1].ink, {});
});
it('masks split credentials before rendering, removes OSC links and bounds history', () => {
  const lines = paneLines(
    'TOKEN=abc\x1b[31mdef\nAuthorization: Bearer\n\nprivate\n\x1b]8;;https://secret\x07label\x1b]8;;\x07'
  );
  assert.deepEqual(lines, [
    '\x1b[mTOKEN=[redacted]',
    'Authorization: [redacted]',
    '',
    '[redacted]',
    'label',
  ]);
  assert.equal(paneLines('row\n'.repeat(2200)).length, 2000);
});

it('rechecks continued headers when unchanged lines move', () => {
  assert.deepEqual(paneLines('Ready\nvalue'), ['Ready', 'value']);
  assert.deepEqual(paneLines('Bearer\nvalue'), ['Bearer', '[redacted]']);
});

it('masks complete shell words across SGR, escapes and newlines', () => {
  for (const name of [
    'password',
    'passwd',
    'token',
    'secret',
    'api-key',
    'apikey',
    'auth',
    'bearer',
    'authorization',
    'cookie',
    'key',
  ]) {
    assert.deepEqual(paneLines(`--\x1b[32m${name} one\\ tw\x1b[m o`), [
      `\x1b[m--${name} [redacted] o`,
    ]);
  }
  assert.deepEqual(
    paneLines(
      'TOKEN=one\\ two\nTOKEN=left"right tail"\nTOKEN=\'first\nsecond\' ok'
    ),
    [
      'TOKEN=[redacted]',
      'TOKEN=[redacted]',
      'TOKEN=[redacted]',
      '[redacted] ok',
    ]
  );
});
