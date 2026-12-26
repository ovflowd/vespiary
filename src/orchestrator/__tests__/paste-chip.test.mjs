import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pasteChip } from '../pane-input.mjs';

describe('a collapsed paste', () => {
  const text = 'one\ntwo\nthree\nfour\nfive\nsix';

  it('is recognised when the chip counts line breaks', () => {
    assert.equal(pasteChip('[Pasted text #1 +5 lines]', text), true);
  });

  it('is recognised when the chip counts lines', () => {
    assert.equal(pasteChip('[Pasted text #1 +6 lines]', text), true);
  });

  it('is not claimed when the count belongs to other text', () => {
    assert.equal(pasteChip('[Pasted text #1 +4 lines]', text), false);
    assert.equal(pasteChip('[Pasted text #1 +7 lines]', text), false);
  });
});
