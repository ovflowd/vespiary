import { withThemeByDataAttribute } from '@storybook/addon-themes';

/** @import { Preview } from '@storybook/preact-vite' */

/**
 * The toolbar's theme switch sets `data-theme` on the root element, as the
 * dashboard's own switch does.
 *
 * @type {Preview['decorators']}
 */
export const decorators = [
  withThemeByDataAttribute({
    themes: { light: 'light', dark: 'dark' },
    defaultTheme: 'light',
    attributeName: 'data-theme',
  }),
];

/**
 * Every story is an accessibility test too: an axe violation fails it, in
 * Storybook's panel and in `node --run test:storybook`. The toolbar's
 * viewports are nodejs.org's two sizes, a phone and a small desktop: one below
 * all of the dashboard's narrow-screen breakpoints, one above them. The story
 * tests run at both.
 *
 * @type {Preview['parameters']}
 */
export const parameters = {
  a11y: { test: 'error' },
  layout: 'padded',
  viewport: {
    options: {
      small: {
        name: 'Small (414 × 896)',
        styles: { width: '414px', height: '896px' },
        type: 'mobile',
      },
      large: {
        name: 'Large (1024 × 768)',
        styles: { width: '1024px', height: '768px' },
        type: 'desktop',
      },
    },
  },
};
