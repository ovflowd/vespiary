import { useEffect, useRef, useState } from 'preact/hooks';

import { COPIED_MS } from './constants.mjs';
import { toastError } from './toast.mjs';

/**
 * Copies a text to the clipboard, and says for a moment that it did. When the
 * browser refuses, a toast says to copy it by hand.
 *
 * @param {string | (() => string)} text - What to copy
 * @returns {[boolean, () => Promise<void>]} Whether it was just copied, and
 * the copy
 */
export const useCopy = text => {
  const [copied, setCopied] = useState(false);
  const timer = useRef(
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  /** Copies the text, or explains that the browser refused. */
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        typeof text === 'function' ? text() : text
      );
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      toastError(
        new Error(
          'The browser blocked the clipboard. Select the text and copy it yourself.'
        )
      );
    }
  };

  return [copied, copy];
};
