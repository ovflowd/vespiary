import { signal } from '@preact/signals';

import { THEME_KEY, THEMES } from './constants.mjs';

/** @typedef {typeof THEMES[number]} Theme */

/**
 * The theme saved in this browser.
 *
 * @returns {Theme} `light` or `dark` when chosen, else `system`
 */
const stored = () => {
  const value = localStorage.getItem(THEME_KEY);

  return value === 'light' || value === 'dark' ? value : 'system';
};

/** The colour theme in use. */
export const theme = signal(stored());

/**
 * Applies a theme to the document; `system` follows the operating system.
 *
 * @param {Theme} value - The theme to show
 * @returns {void}
 */
const apply = value => {
  if (value === 'system') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', value);
  }
};

apply(theme.value);

/** @param {Theme} value - The browser theme to apply and remember */
export const setTheme = value => {
  theme.value = value;

  if (value === 'system') {
    localStorage.removeItem(THEME_KEY);
  } else {
    localStorage.setItem(THEME_KEY, value);
  }

  apply(value);
};

/** Switches to the next theme in the sidebar. */
export const cycleTheme = () => {
  setTheme(
    THEMES[(THEMES.indexOf(theme.value) + 1) % THEMES.length] ?? 'system'
  );
};
