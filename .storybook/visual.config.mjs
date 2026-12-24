import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { STORYBOOK_TEST_PROVIDE_KEY } from '@storybook/addon-vitest/constants';
import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.mjs';

/** @import { PlaywrightProviderOptions } from '@vitest/browser-playwright' */
/** @import { TestProjectInlineConfiguration } from 'vitest/config' */

const root = join(import.meta.dirname, '..');
const output = String(process.env.VESPIARY_VISUAL_OUTPUT);

/**
 * @param {string} side - Folder of the images
 * @returns {(image: { arg: string, ext: string }) => string} Path resolver
 */
const inside =
  side =>
  ({ arg, ext }) =>
    join(output, side, `${arg}${ext}`);

const projects = /** @type {TestProjectInlineConfiguration[]} */ (
  base.test?.projects
);
for (const { test } of projects) {
  const options = /** @type {PlaywrightProviderOptions} */ (
    test?.browser?.provider?.options
  );
  // Repainting only parts of a page draws rounded corners a little
  // differently from one run to the next.
  options.launchOptions = {
    ...options.launchOptions,
    args: ['--disable-partial-raster'],
  };
}

// Vite and Vitest read only a config file's default export.
export default mergeConfig(
  base,
  defineConfig({
    // Main's tree links to this checkout's packages.
    server: {
      fs: { allow: [root, realpathSync(join(root, 'node_modules')), output] },
    },
    test: {
      api: { allowWrite: true },
      attachmentsDir: join(output, 'attachments'),
      setupFiles: [join(import.meta.dirname, 'visual.setup.mjs')],
      provide: {
        now: Number(process.env.VESPIARY_VISUAL_NOW),
        // The story tests check accessibility.
        [STORYBOOK_TEST_PROVIDE_KEY]: { a11y: false },
      },
      browser: {
        expect: {
          toMatchScreenshot: {
            // The default threshold accepts a grey panel turning pink.
            comparatorOptions: { threshold: 0, includeAA: true },
            resolveScreenshotPath: inside('before'),
            resolveDiffPath: inside('after'),
          },
        },
      },
    },
  })
);
