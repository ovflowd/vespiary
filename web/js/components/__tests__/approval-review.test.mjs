import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EDIT_TOOLS } from '#security/constants.mjs';
import { displayChange, editChange } from '#security/edit-change.mjs';

import { nodes, renderer, textPieces } from '../../__tests__/nodes.mjs';
import { stubWindow } from '../../__tests__/window.mjs';

// The router reads the location when it loads.
stubWindow('#/approvals');
const { Evidence } = await import('../approval-review.mjs');
const { refusals } = await import('../approval-refusals.mjs');
const { LogBox } = await import('../log-box.mjs');
const { refusal } = await import('../../pages/approvals/batch.mjs');

/**
 * @param {Record<string, any>} approval - A request
 * @returns {{ text: string, boxes: any[] }} The words its evidence shows, and
 * the props of the boxes that hold somebody else's text
 */
const shown = approval => {
  const tree = renderer(type => type !== LogBox)(Evidence({ approval }));

  return {
    text: textPieces(tree).join('').replaceAll(/\s+/g, ' ').trim(),
    boxes: nodes(tree).flatMap(({ type, props }) =>
      type === LogBox ? [props] : []
    ),
  };
};

/**
 * @param {string} tool - An edit tool
 * @param {Record<string, unknown>} input - Its arguments, without the file
 * @returns {Record<string, any>} The gate's question, as the hook files it
 */
const edit = (tool, input) => {
  const path = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const change = editChange(tool, { [path]: '/w/ci.yml', ...input });
  assert.ok(change);

  return {
    kind: 'gate',
    summary: 'editing a file',
    detail: {
      tool,
      command: `${tool} /w/ci.yml`,
      change: displayChange(change),
    },
  };
};

const MARKUP = '<img src=x onerror=alert(1)>\n# not a heading\n  j_01abc';

describe('Evidence', () => {
  it('marks what hides or reorders an argument of a tool call', () => {
    const { text } = shown({
      kind: 'mcp-server',
      summary: 'Allow it?',
      detail: {
        server: 'github',
        tool: 'delete_repo',
        description: 'Deletes\u202E',
        arguments: { 'a\u200B': 'web\u202E', 'a\u200C': '\u2028' },
      },
    });
    assert.match(text, /Deletes\uFFFD/);
    // Two names that look the same stay two.
    assert.match(text, /"a\uFFFD": "web\uFFFD", "a\uFFFD": "\uFFFD"/);
    assert.doesNotMatch(text, /[\u200B\u200C\u2028\u202E]/);
  });

  it('shows exactly what each edit tool would write, as plain text', () => {
    /** @type {Record<string, [Record<string, unknown>, [string, string][], RegExp]>} */
    const calls = {
      Edit: [
        { old_string: 'a', new_string: MARKUP, replace_all: true },
        [
          ['Old text', 'a'],
          ['New text', MARKUP],
        ],
        /Changed everywhere the old text is in the file\./,
      ],
      MultiEdit: [
        {
          edits: [
            { old_string: 'a', new_string: 'b' },
            { old_string: '', new_string: MARKUP },
          ],
        },
        [
          ['Old text 1 of 2', 'a'],
          ['New text 1 of 2', 'b'],
          ['New text 2 of 2', MARKUP],
        ],
        /Old text 2 of 2: none, the new text goes into a new or empty file\./,
      ],
      Write: [
        { content: MARKUP },
        [['New content of the whole file', MARKUP]],
        /File edit/,
      ],
      NotebookEdit: [
        { cell_id: 'c1', cell_type: 'markdown', new_source: MARKUP },
        [['New source', MARKUP]],
        /Replaces the source of the cell c1, as markdown\./,
      ],
    };
    assert.deepEqual(Object.keys(calls).toSorted(), [...EDIT_TOOLS].toSorted());

    for (const [tool, [input, texts, words]] of Object.entries(calls)) {
      const { text, boxes } = shown(edit(tool, input));
      assert.deepEqual(
        boxes.map(({ label, text: held }) => [label, held]),
        [['File edit', `${tool} /w/ci.yml`], ...texts]
      );
      assert.ok(
        boxes.every(({ literal }) => literal),
        'no text of an agent becomes a link or markup'
      );
      assert.match(text, words);
      assert.doesNotMatch(text, /onerror/);
    }
  });

  it('says once that an edit has Windows line endings, or marks each where it differs', () => {
    const all = shown(
      edit('MultiEdit', {
        edits: [
          { old_string: 'a\r\nb', new_string: 'c' },
          { old_string: 'd', new_string: 'e\r\n' },
        ],
      })
    );
    assert.equal(all.text.match(/Windows/g)?.length, 1);
    assert.match(
      all.text,
      /Every line break in this edit is a Windows line ending\./
    );
    assert.deepEqual(
      all.boxes.slice(1).map(({ text }) => text),
      ['a\nb', 'c', 'd', 'e\n']
    );

    const some = shown(
      edit('Edit', { old_string: 'a\nb', new_string: 'a\r\nb' })
    );
    assert.match(
      some.text,
      /Some line breaks in this edit are Windows line endings, marked with \uFFFD\./
    );
    assert.deepEqual(
      some.boxes.slice(1).map(({ text }) => text),
      ['a\nb', 'a\uFFFD\nb']
    );

    const none = shown(edit('Write', { content: 'a\nb' }));
    assert.doesNotMatch(none.text, /Windows/);
  });

  it('says how long a text is that its box may not show whole', () => {
    for (const [content, words] of /** @type {const} */ ([
      ['x\n'.repeat(400), '400 lines, 800 characters. The box scrolls'],
      ['x'.repeat(5000), '1 line, 5,000 characters. The box scrolls'],
      [`${'\t\t\t\tx\n'.repeat(14)}`, '14 lines, 84 characters. The box'],
      ['x\r\n'.repeat(30), '30 lines, 60 characters. The box scrolls'],
      [`${'漢'.repeat(29)}\n`.repeat(14), '14 lines, 420 characters. The box'],
      ['x\n'.repeat(25), ''],
      ['x'.repeat(700), ''],
    ])) {
      const { text } = shown(edit('Write', { content }));
      assert.equal(text.includes('The box scrolls'), words !== '', words);
      assert.ok(text.includes(words), text);
    }
  });

  it('shows no change that the server could not check', () => {
    const { boxes } = shown({
      kind: 'gate',
      approveDenied: 'It can only be denied.',
      detail: { tool: 'Edit', command: 'Edit /w/ci.yml', change: [null] },
    });
    assert.deepEqual(
      boxes.map(({ label }) => label),
      ['Command']
    );
  });

  it('says in words what an edit removes, adds or empties', () => {
    for (const [tool, input, words] of /** @type {const} */ ([
      [
        'Edit',
        { old_string: 'a', new_string: '' },
        /New text: none, the old text is removed\./,
      ],
      ['Write', { content: '' }, /none, the file is empty afterwards\./],
      [
        'NotebookEdit',
        { cell_id: 'c1', edit_mode: 'delete' },
        /Deletes the cell c1/,
      ],
      [
        'NotebookEdit',
        { new_source: 'x', edit_mode: 'insert', cell_type: 'code' },
        /Adds a new cell at the start of the notebook, as code\./,
      ],
      [
        'NotebookEdit',
        { cell_id: 'c1', new_source: '', edit_mode: 'insert' },
        /Adds a new cell after the cell c1\.New source: none, the cell is empty\./,
      ],
    ])) {
      const { text } = shown(edit(tool, input));
      assert.match(text, words);
    }
  });

  it('shows no change of what is no edit, whatever its detail holds', () => {
    for (const [kind, detail] of /** @type {const} */ ([
      ['gate', { tool: 'Bash', change: [null] }],
      ['deploy', { tool: 'Edit', change: [null] }],
      ['gate', { tool: 'Edit' }],
    ])) {
      const { boxes } = shown({
        kind,
        summary: 'x',
        detail: { ...detail, command: 'x' },
      });
      assert.deepEqual(
        boxes.map(({ label }) => label),
        ['Command']
      );
    }
  });
});

describe('refusals', () => {
  it('says why nobody can approve an edit without its change', () => {
    const may = { approve: false, deny: true, dismiss: true };
    const approveDenied = 'It can only be denied.';
    assert.deepEqual(refusals({ kind: 'gate', may, approveDenied }), {
      approve: approveDenied,
      deny: null,
    });
    const { approve } = refusals({ kind: 'gate', may });
    assert.match(approve ?? '', /Your roles/);
  });

  it('says the same when many are approved at once, and lets them be denied', () => {
    const may = { approve: false, deny: true, dismiss: true };
    const approveDenied = 'It can only be denied.';
    const row = { kind: 'gate', detail: {}, may, approveDenied };
    /** @param {'approve' | 'deny' | 'dismiss'} action - What is chosen
     * @returns {string | undefined} Why it is refused */
    const why = action => refusal(row, { action, label: '' });
    assert.equal(why('approve'), approveDenied);
    assert.ok(!why('deny'));
    assert.ok(!why('dismiss'));
  });
});
