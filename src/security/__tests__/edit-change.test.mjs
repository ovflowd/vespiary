import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EDIT_TOOLS } from '../constants.mjs';
import {
  displayChange,
  editChange,
  editChangeSchema,
  maskChange,
  maskedPart,
} from '../edit-change.mjs';

/** @import { EditChange, ToolInput } from '../types.d.ts' */

const file = { file_path: '/w/ci.yml' };
const book = { notebook_path: '/w/a.ipynb' };

/** What each edit tool is called with, and what it changes.
 * @type {Record<string, [ToolInput, EditChange][]>} */
const CALLS = {
  Edit: [
    [
      { ...file, old_string: 'a\n  b', new_string: 'c' },
      [{ before: 'a\n  b', after: 'c' }],
    ],
    [
      { ...file, old_string: 'a', new_string: '', replace_all: true },
      [{ before: 'a', after: '', everywhere: true }],
    ],
    [
      { ...file, old_string: '', new_string: 'c', replace_all: false },
      [{ before: '', after: 'c' }],
    ],
  ],
  MultiEdit: [
    [
      {
        ...file,
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'b', new_string: 'c', replace_all: true },
        ],
      },
      [
        { before: 'a', after: 'b' },
        { before: 'b', after: 'c', everywhere: true },
      ],
    ],
  ],
  Write: [
    [{ ...file, content: 'on: push\n' }, [{ content: 'on: push\n' }]],
    [{ ...file, content: '' }, [{ content: '' }]],
  ],
  NotebookEdit: [
    [
      { ...book, cell_id: 'c1', new_source: 'x = 1' },
      [{ mode: 'replace', cell: 'c1', source: 'x = 1' }],
    ],
    [
      {
        ...book,
        new_source: '# Title',
        cell_type: 'markdown',
        edit_mode: 'insert',
      },
      [{ mode: 'insert', type: 'markdown', source: '# Title' }],
    ],
    [
      { ...book, cell_id: 'c1', new_source: '', edit_mode: 'delete' },
      [{ mode: 'delete', cell: 'c1' }],
    ],
  ],
};

describe('editChange', () => {
  it('knows every edit tool the gate asks about', () => {
    assert.deepEqual(Object.keys(CALLS).toSorted(), [...EDIT_TOOLS].toSorted());
  });

  for (const [tool, calls] of Object.entries(CALLS)) {
    it(`says all that ${tool} writes, as an approval stores it`, () => {
      for (const [input, change] of calls) {
        assert.deepEqual(editChange(tool, input), change);
        assert.deepEqual(
          editChangeSchema.parse(structuredClone(change)),
          change
        );
      }
    });

    it(`cannot show ${tool} with an argument it does not know, or without one it needs`, () => {
      for (const [input] of calls) {
        assert.equal(editChange(tool, { ...input, mode: 'append' }), null);
        const path = 'file_path' in input ? 'file_path' : 'notebook_path';
        const { [path]: _path, ...pathless } = input;
        assert.equal(editChange(tool, pathless), null);
        assert.equal(editChange(tool, { [path]: input[path] }), null);
      }
    });
  }

  it('cannot show what is no text, without failing', () => {
    for (const [tool, input] of /** @type {[string, ToolInput][]} */ ([
      ['Edit', { ...file, old_string: 1, new_string: 'b' }],
      ['Edit', { ...file, old_string: 'a', new_string: ['b'] }],
      ['Edit', { ...file, old_string: 'a', new_string: 'b', replace_all: 'x' }],
      ['MultiEdit', { ...file, edits: [] }],
      ['MultiEdit', { ...file, edits: [null] }],
      [
        'MultiEdit',
        { ...file, edits: [{ old_string: 'a', new_string: 'b', at: 3 }] },
      ],
      ['Write', { ...file, content: { toString: 'x' } }],
      ['NotebookEdit', { ...book, new_source: 'no cell named' }],
      ['NotebookEdit', { ...book, cell_id: 'c1', edit_mode: 'delete', x: 1 }],
      ['Patch', { ...file, content: 'x' }],
      ['constructor', file],
      ['__proto__', file],
    ])) {
      assert.equal(editChange(tool, input), null, JSON.stringify(input));
    }
  });
});

describe('a displayed change', () => {
  it('marks what nobody could see, in every text, and keeps the lines', () => {
    assert.deepEqual(
      displayChange([
        { before: 'a\u200B\n\tb', after: 'c\u202E' },
        { content: 'd\u2028\r\ne' },
        { mode: 'delete', cell: 'c\u2066' },
      ]),
      [
        { before: 'a\uFFFD\n\tb', after: 'c\uFFFD' },
        { content: 'd\uFFFD\r\ne' },
        { mode: 'delete', cell: 'c\uFFFD' },
      ]
    );
  });

  it('keeps Windows line endings, and marks a lone carriage return', () => {
    assert.deepEqual(
      displayChange([{ before: 'a\nb\r\n', after: 'a\r\nb\rc\r\r\n' }]),
      [{ before: 'a\nb\r\n', after: 'a\r\nb\uFFFDc\uFFFD\r\n' }]
    );
  });

  it('differs once masked wherever a secret is, and says where', () => {
    /** @type {EditChange} */
    const plain = [
      { before: 'runs-on: a', after: 'runs-on: b', everywhere: true },
    ];
    assert.deepEqual(maskChange(plain), plain);

    for (const secret of [
      'password: hunter2hunter2',
      `AKIA${'A'.repeat(16)}`,
      `ghp_${'a'.repeat(36)}`,
    ]) {
      for (const change of /** @type {EditChange[]} */ ([
        [{ before: secret, after: '' }],
        [{ before: '', after: secret }],
        [{ content: `${'x '.repeat(500)}${secret}` }],
        [{ mode: 'replace', cell: 'c1', source: secret }],
        [{ mode: 'delete', cell: secret }],
      ])) {
        const masked = maskChange(change);
        assert.notDeepEqual(masked, change);
        const part = maskedPart(change, masked);
        assert.match(part, /\*{3}|\[redacted\]/);
        assert.ok(!part.includes(secret));
        assert.ok(part.length <= 200);
      }
    }
  });
});
