import assert from 'node:assert/strict';
import { it } from 'node:test';

import { editorHistory, formatEdit, listEdit } from '../editor.mjs';

/** @param {string} value - Text
 * @param {number} [selectionStart] - Start of selection
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The value, selection start and length.
 */
const box = (value, selectionStart = value.length) => ({
  value,
  selectionStart,
  selectionEnd: value.length,
});

it('coalesces adjacent typing and isolates formatting with its selection', () => {
  const history = editorHistory();
  history.record(box(''), box('a'), true, 0);
  history.record(box('a'), box('ab'), true, 400);
  history.record(box('ab'), box('abc'), true, 950);
  const selection = box('abc', 0);
  const bold = formatEdit(selection, 'Bold');
  history.record(selection, bold);
  assert.deepEqual(history.move(bold, false), selection);
  assert.deepEqual(history.move(selection, true), bold);
  assert.deepEqual(formatEdit(bold, 'Bold'), selection);
  history.move(bold, false);
  assert.deepEqual(history.move(selection, false), box('ab'));
  assert.deepEqual(history.move(box('ab'), false), box(''));
  assert.equal(history.undo, false);
  history.record(box(''), box('x'));
  assert.equal(history.redo, false);
});

it('bounds history and preserves the latest edits', () => {
  const history = editorHistory();
  for (let i = 0; i < 101; i++) {
    history.record(box(String(i)), box(String(i + 1)));
  }
  for (let i = 101; i > 1; i--) {
    assert.deepEqual(history.move(box(String(i)), false), box(String(i - 1)));
  }
  assert.equal(history.undo, false);
});

it('continues and indents lists, clearing completed task markers', () => {
  for (const [text, marker] of [
    ['- a', '- '],
    ['  9. a', '  10. '],
    ['* [x] a', '* [ ] '],
  ]) {
    assert.equal(
      listEdit(box(text), 'Enter', false)?.value,
      `${text}\n${marker}`
    );
  }
  assert.deepEqual(listEdit(box('- '), 'Enter', false), box(''));
  assert.deepEqual(listEdit(box('- a'), 'Tab', false), box('  - a'));
  assert.deepEqual(listEdit(box('  - a'), 'Tab', true), box('- a'));
  assert.equal(listEdit(box('- a'), 'Tab', true), undefined);
  assert.equal(listEdit(box('text'), 'Tab', false), undefined);
});

it('toggles line styles and code fences', () => {
  const selection = box('one\ntwo', 0);
  for (const action of [
    'H2',
    'Quote',
    'Numbered list',
    'Task list',
    'Code block',
    'Link',
    'Strikethrough',
  ]) {
    const styled = formatEdit(selection, action, 'js');
    assert.equal(formatEdit(styled, action).value, selection.value);
  }
});

it('inserts blocks and selects only the editable part of a placeholder', () => {
  const empty = box('');
  for (const [action, arg] of [
    ['Table', '| Header |\n| --- |\n| Cell |'],
    ['Horizontal rule', '---'],
  ]) {
    const inserted = formatEdit(empty, action, arg);
    assert.equal(inserted.value, `${arg}\n\n`);
    assert.deepEqual(formatEdit(inserted, action, arg), empty);
  }
  const mention = formatEdit(empty, 'Mention');
  assert.equal(mention.value, '@person');
  assert.equal(mention.selectionStart, 1);
  assert.equal(mention.selectionEnd, 7);
  assert.equal(formatEdit(box('## Title'), 'Normal text').value, 'Title');
  assert.equal(formatEdit(box('issue', 0), 'Reference').value, '#issue');
});
