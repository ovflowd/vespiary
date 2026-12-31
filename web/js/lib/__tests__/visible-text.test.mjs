import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { displayCommand } from '#security/call-text.mjs';

import { visibleText } from '../visible-text.mjs';

const TAG = String.fromCodePoint(0xe_00_61);

describe('visibleText', () => {
  it('marks every character that does not show, in a file as in a command', () => {
    const hidden = [
      ['reversed text', '\u202e'],
      ['a zero-width space', '\u200b'],
      ['a tag character', TAG],
      ['an annotation mark', '\ufff9'],
      ['a variation selector', '\ufe0f'],
      ['a filler', '\u3164'],
      ['an empty Braille cell', '\u2800'],
      ['a blank hieroglyph', '\u{13441}'],
      ['a half blank hieroglyph', '\u{13442}'],
      ['a Khitan filler', '\u{16fe4}'],
      ['a no-break space', '\u00a0'],
      ['a line separator', '\u2028'],
      ['an escape', '\u001b'],
      ['a backspace', '\b'],
      ['a lone carriage return', '\r'],
      ['a byte order mark', '\ufeff'],
    ];
    for (const [name, char] of hidden) {
      assert.equal(visibleText(`a${char}b`), 'a\ufffdb', name);
      assert.equal(displayCommand(`a${char}b`), 'a\ufffdb', name);
    }
    assert.equal(visibleText(TAG.repeat(3)), '\ufffd'.repeat(3));
  });

  it('keeps everything that shows, tabs, blanks and line breaks', () => {
    const text = 'if x:\n\tprint("é 日本 🎉")  \n\n    # end\n';
    assert.equal(visibleText(text), text);
    assert.equal(visibleText('one\r\ntwo\r\n'), 'one\ntwo\n');
  });
});
