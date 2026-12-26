import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  defaultNodeName,
  matchNode,
  nodeLabel,
  nodeNameKey,
  registeredNodeName,
  sameNodeName,
} from '../node-name.mjs';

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

describe('names of registered nodes', () => {
  const laptop = { id: 'n_01bbbb', name: 'Laptop' };
  const others = [
    laptop,
    { id: 'n_01cccc', name: 'Büro straße' },
    { id: 'n_01dddd', name: 'my-box' },
  ];
  /**
   * The name a node gets next to the others.
   *
   * @param {string} asked - The name it sends
   * @param {Partial<Parameters<typeof registeredNodeName>[1]>} [registered]
   * - What differs from a new node with a configured name
   * @returns {string}
   */
  const give = (asked, registered) =>
    registeredNodeName(asked, { id: 'n_01zzzz', others, ...registered });

  for (const same of [
    'laptop',
    'LAPTOP',
    'ｌａｐｔｏｐ',
    'lap\u200Btop',
    'lap\u00ADtop',
    'laptop\u2800',
    ' laptop\u00A0',
    'Bu\u0308ro  STRASSE',
    'My\u2010Box',
    'my\u2013box',
    'my\u2212box',
    'n_01bbbb',
    'N_01BBBB',
    'ｎ＿01bbbb',
  ]) {
    it(`gives no other node ${JSON.stringify(same)}`, () => {
      const kept = give(same, { held: 'mini' });
      const first = give(same);

      assert.equal(kept, 'mini');
      for (const { id, name } of others) {
        assert.notEqual(nodeNameKey(first), nodeNameKey(name));
        assert.notEqual(nodeNameKey(first), nodeNameKey(id));
      }
    });
  }

  for (const like of [
    'n_box',
    'N_99',
    'laptop (n_01bbbb)',
    '\u200Bn_1',
    'ʼn_01bbbb',
    '\n',
    '\uD83D',
  ]) {
    it(`gives a plain name instead of ${JSON.stringify(like)}`, () => {
      assert.match(give(like, { others: [] }), /^node-[0-9a-f]{8}$/);
      assert.equal(give(like, { held: 'mini', others: [] }), 'mini');
    });
  }

  it('lets a node keep and change its own name', () => {
    assert.equal(give('mini', { held: 'mini' }), 'mini');
    assert.equal(give('Mini', { held: 'mini' }), 'Mini');
    assert.equal(give('main_box', { held: 'mini' }), 'main_box');
    assert.equal(give('host', { held: 'mini', fromHost: true }), 'mini');
    assert.equal(
      give('Laptop', { held: 'Laptop' }),
      'Laptop',
      'a double name from before stays until someone changes it'
    );
  });

  it('lets a node carry its own id, unless that is the name of another', () => {
    assert.equal(give('n_01zzzz'), 'n_01zzzz');
    assert.equal(give('n_01zzzz', { held: 'mini' }), 'n_01zzzz');
    assert.equal(
      give('n_01zzzz', {
        held: 'mini',
        others: [{ id: 'n_01aaaa', name: 'n_01zzzz' }],
      }),
      'mini'
    );
  });

  for (const name of ['main_box', 'john_doe', 'Grün_box', 'kön_ig', '機n_1']) {
    it(`leaves the word ${name} as it is`, () => {
      assert.equal(give(name), name);
    });
  }

  it('leaves out what nobody sees and never cuts a character in half', () => {
    const joined = '👩\u200D💻';
    const given = give(joined);
    assert.equal(given, '👩💻');
    assert.ok(sameNodeName(joined, given));

    const long = `${'x'.repeat(61)}💻y`;
    const second = give(long, { others: [{ id: 'n_01eeee', name: long }] });
    assert.equal(second, `${'x'.repeat(61)}-2`);
    assert.ok(second.isWellFormed());
  });

  it('numbers the first name that is taken', () => {
    assert.equal(give('laptop'), 'laptop-2');
    assert.equal(give('laptop', { fromHost: true }), 'laptop-2');
  });
});

it('labels a node with its visible name in quotes and its id', () => {
  assert.equal(
    nodeLabel({ id: 'n_01aaaa', name: 'lap\u202Etop\n "x"' }),
    '"laptop \\"x\\"" (n_01aaaa)'
  );
});

describe('finding a node by id or name', () => {
  const first = { id: 'n_01aaaa', name: 'laptop' };
  const second = { id: 'n_01bbbb', name: 'office' };

  it('takes an id before a name', () => {
    const shadow = { id: 'n_01cccc', name: 'n_01bbbb' };

    assert.equal(matchNode([shadow, first, second], 'n_01bbbb'), second);
  });

  it('takes a name that one node holds, as it is written', () => {
    assert.equal(matchNode([first, second], 'office'), second);
    assert.equal(matchNode([first, second], 'Office'), undefined);
    assert.equal(matchNode([first, second], 'other'), undefined);
  });

  for (const name of ['laptop', 'LAPTOP', 'ｌaptop', 'N_01AAAA']) {
    it(`refuses ${name} when another node is called ${name} too`, () => {
      const same = { ...second, name };

      assert.throws(() => matchNode([first, same], name), {
        code: 'E_INVALID',
        message: /n_01aaaa or n_01bbbb/,
      });
    });
  }
});
