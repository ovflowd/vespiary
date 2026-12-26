import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CopyValue } from '../buttons/copy-value.mjs';
import { elements } from './element-children.mjs';

describe('CopyValue', () => {
  it('opens a link apart from the dashboard, without its address', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'https://example.com/device', link: true })
    );
    const [link, button] = elements(value);
    assert.equal(link.props.children.type, 'a');
    assert.equal(link.props.children.props.target, '_blank');
    assert.equal(link.props.children.props.rel, 'noopener noreferrer');
    assert.equal(button.props.text, 'https://example.com/device');
  });

  it('shows a link a browser could run as plain text', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'javascript:alert(1)', link: true })
    );
    const [text, button] = elements(value);
    assert.equal(text.props.children.type, 'code');
    assert.equal(button.props.text, 'javascript:alert(1)');
  });

  it('hands its accessible name to the button', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'vespiary status', name: 'Copy fix for status' })
    );
    const [, button] = elements(value);
    assert.equal(button.props.label, 'Copy');
    assert.equal(button.props.name, 'Copy fix for status');
  });
});
