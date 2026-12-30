import assert from 'node:assert/strict';
import { it } from 'node:test';

import { scrubText } from '../log-text.mjs';

it('masks the rest of an unclosed quoted password before clipping', () => {
  for (const quote of ['"', "'"]) {
    assert.equal(
      scrubText(
        `connect password=${quote}fake secret with spaces\nand a second line`
      ),
      'connect password=[redacted]'
    );
    assert.equal(
      scrubText(`connect password=${quote}fake secret\\`),
      'connect password=[redacted]'
    );
    assert.equal(
      scrubText(
        `connect password=${quote}fake \\${quote} secret${quote} ready`
      ),
      'connect password=[redacted] ready'
    );
  }
});
