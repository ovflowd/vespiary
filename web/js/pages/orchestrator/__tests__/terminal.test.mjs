import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  atEnd,
  MAX_COLUMNS,
  MIN_COLUMNS,
  PIN_SLACK_PX,
  terminalColumns,
} from '../terminal.mjs';

describe('orchestrator pane view', () => {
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
