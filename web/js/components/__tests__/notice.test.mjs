import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Notice } from '../notice.mjs';
import { elements } from './element-children.mjs';

describe('Notice', () => {
  it('is tinted by its tone, the info tint being the plain box', () => {
    const info = /** @type {any} */ (Notice({ children: 'x' }));
    const warn = /** @type {any} */ (Notice({ tone: 'warn', class: 'row' }));
    assert.equal(info.props.class, 'notice');
    assert.equal(warn.props.class, 'notice warn row');
  });

  it('is a live region only when asked, and shows its title first', () => {
    const quiet = /** @type {any} */ (Notice({ children: 'x' }));
    const alert = /** @type {any} */ (
      Notice({ tone: 'danger', role: 'alert', title: 'Last error' })
    );
    assert.equal(quiet.props.role, undefined);
    assert.equal(alert.props.role, 'alert');
    const [title] = elements(alert);
    assert.equal(title.type, 'strong');
    assert.equal(title.props.children, 'Last error');
  });
});
