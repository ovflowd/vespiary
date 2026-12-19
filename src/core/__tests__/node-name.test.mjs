import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultNodeName } from '../node-name.mjs';

describe('default node names', () => {
  for (const size of [63, 64, 65, 200]) {
    it(`fits a ${size}-character label with or without a domain`, () => {
      const label = 'A'.repeat(size);
      const expected = label.slice(0, 64);

      assert.equal(defaultNodeName(label), expected);
      assert.equal(defaultNodeName(`${label}.local`), expected);
    });
  }

  it('keeps case and spaces, replaces unsupported characters and trims separators', () => {
    assert.equal(defaultNodeName(' -Mac Mini_2--.lan'), 'Mac Mini_2');
    assert.equal(defaultNodeName('ALPHA.home'), 'ALPHA');
    assert.equal(defaultNodeName('Desk🚀Top.lab.example.org.'), 'Desk-Top');
    assert.equal(defaultNodeName('München/東京/PC'), 'M-nchen-PC');
  });

  it('ends at the last complete segment, including one ending at 64', () => {
    const prefix = 'x'.repeat(60);
    for (const separator of ['-', '_', ' ']) {
      assert.equal(
        defaultNodeName(`${prefix}${separator}longer.local`),
        prefix
      );
      assert.equal(
        defaultNodeName(`${prefix}${separator}Pro-Max`),
        `${prefix}${separator}Pro`
      );
    }
  });

  it('generates a short id when the host label has no usable characters', () => {
    for (const host of ['', '...', ' -__ ', '東京.local', '🚀']) {
      assert.match(defaultNodeName(host), /^node-[0-9a-f]{8}$/);
    }
  });
});
