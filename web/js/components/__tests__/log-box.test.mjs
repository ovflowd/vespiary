import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LogBox } from '../log-box.mjs';
import { elements } from './element-children.mjs';

describe('LogBox', () => {
  it('is a named, focusable region, so it can be found and scrolled from the keyboard', () => {
    const view = /** @type {any} */ (
      LogBox({ label: 'Agent output', text: '' })
    );
    const [box] = elements(view);
    assert.equal(box.type, 'pre');
    // A bare pre is generic, which ARIA forbids to name.
    assert.equal(box.props.role, 'region');
    assert.equal(box.props['aria-label'], 'Agent output');
    assert.equal(box.props.tabindex, '0');
    assert.ok([box.props.children].flat().includes('(empty)'));
  });

  it('keeps one tree in both modes, so a switch keeps the text element and its scroll', () => {
    const plain = /** @type {any} */ (
      LogBox({ label: 'Pane', text: 'x', tall: true })
    );
    const terminal = /** @type {any} */ (
      LogBox({ label: 'Pane', text: 'x', terminal: true, tall: true })
    );
    assert.equal(plain.type, 'div');
    assert.equal(terminal.type, 'div');
    assert.equal(plain.props.class, undefined);
    assert.equal(terminal.props.class, 'terminal-fit');
    const [plainBox] = elements(plain);
    const [terminalBox] = elements(terminal);
    assert.equal(plainBox.type, terminalBox.type);
    assert.equal(plainBox.props.class, 'log tall');
    assert.equal(terminalBox.props.class, 'log tall terminal');
  });
});
