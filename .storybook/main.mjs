import { markdownAssets } from './markdown-assets.mjs';

/** @import { InlineConfig } from 'vite' */
/** @import { StorybookConfig } from '@storybook/preact-vite' */

/**
 * The stories of the shared components. They sit in the `__tests__` folder
 * beside the components, like their unit tests, so the daemon never serves
 * them and the package never ships them.
 *
 * @type {StorybookConfig['stories']}
 */
export const stories = ['../web/js/components/__tests__/*.stories.mjs'];

/** @type {StorybookConfig['addons']} */
export const addons = [
  '@storybook/addon-a11y',
  '@storybook/addon-themes',
  '@storybook/addon-vitest',
];

/** @type {StorybookConfig['framework']} */
export const framework = { name: '@storybook/preact-vite', options: {} };

/**
 * Nothing phones home: CI blocks egress outside its allowlist, and a
 * contributor's machine should not report usage either.
 *
 * @type {StorybookConfig['core']}
 */
export const core = {
  disableTelemetry: true,
  disableWhatsNewNotifications: true,
};

/**
 * The stylesheets as files, unbundled, so the stories get exactly the CSS the
 * dashboard does: app.css at the path the daemon serves it from, and uPlot's
 * from its package folder, the same file the daemon serves as
 * `/vendor/uplot.css`. The logo is at its path too, for the pages that show it.
 *
 * @type {StorybookConfig['staticDirs']}
 */
export const staticDirs = [
  { from: '../web/css', to: '/ui/css' },
  { from: '../web/favicon.svg', to: '/ui/favicon.svg' },
  { from: '../node_modules/uplot/dist', to: '/vendor' },
];

/**
 * Links the stylesheets like `web/index.html` does.
 *
 * @param {string} head - What Storybook puts in the preview's head
 * @returns {string} The head with the stylesheets
 */
export const previewHead = head => `${head}
<link rel="stylesheet" href="./vendor/uPlot.min.css" />
<link rel="stylesheet" href="./ui/css/app.css" />`;

/**
 * Serves the diagram iframe under the dashboard's policy in interactive stories.
 * @param {InlineConfig} config - Storybook's Vite configuration
 * @returns {InlineConfig} Configuration with the sandbox assets
 */
export const viteFinal = config => ({
  ...config,
  plugins: [...(config.plugins ?? []), markdownAssets()],
});
