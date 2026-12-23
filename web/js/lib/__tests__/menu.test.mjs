import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { picksEntry } from '../menu.mjs';

/**
 * A click on a button with these attributes.
 *
 * @param {Record<string, string>} attributes - What the button says of itself
 * @returns {MouseEvent} The click
 */
const click = attributes => {
  const entry = {
    ariaExpanded: attributes['aria-expanded'] ?? null,
    ariaHasPopup: attributes['aria-haspopup'] ?? null,
    getAttribute: (/** @type {string} */ name) => attributes[name] ?? null,
  };
  return /** @type {any} */ ({ target: { closest: () => entry } });
};

describe('picksEntry', () => {
  it('counts an entry that runs already, as after a real click', () => {
    assert.equal(picksEntry(click({})), true);
    assert.equal(
      picksEntry(click({ 'aria-disabled': 'true', 'aria-busy': 'true' })),
      true
    );
  });

  it('keeps the menu open for a refused entry and one with a picker', () => {
    assert.equal(picksEntry(click({ 'aria-disabled': 'true' })), false);
    assert.equal(
      picksEntry(click({ 'aria-haspopup': 'menu', 'aria-expanded': 'true' })),
      false
    );
  });
});
