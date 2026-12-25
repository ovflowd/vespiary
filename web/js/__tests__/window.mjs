/**
 * Installs the smallest `window` the router needs, for a test without a
 * browser.
 *
 * @param {string} hash - The route the test starts on
 */
export const stubWindow = hash => {
  globalThis.window = /** @type {any} */ ({
    location: { hash },
    addEventListener() {},
    history: { replaceState() {} },
  });
};
