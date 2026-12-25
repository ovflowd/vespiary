import assert from 'node:assert/strict';
import { it } from 'node:test';

it('loads and applies themes when accessing browser storage throws', async () => {
  const attributes = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    get() {
      throw new DOMException('Storage access denied', 'SecurityError');
    },
  });
  globalThis.document = /** @type {any} */ ({
    documentElement: {
      setAttribute: attributes.set.bind(attributes),
      removeAttribute: attributes.delete.bind(attributes),
    },
  });

  const { theme, setTheme } = await import('../theme.mjs');
  assert.equal(theme.value, 'system');
  setTheme('dark');
  assert.equal(attributes.get('data-theme'), 'dark');
  setTheme('system');
  assert.equal(attributes.has('data-theme'), false);
});
