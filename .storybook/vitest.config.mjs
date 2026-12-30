import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

import { VENDOR } from '../src/api/routes/web-assets.mjs';
import { markdownAssets } from './markdown-assets.mjs';
import { StorySequencer } from './sequencer.mjs';

/** @import { TestProjectInlineConfiguration } from 'vitest/config' */

/**
 * The files without a story for touch input. Vitest would open each of them
 * only to skip all it has.
 *
 * @returns {string[]} Their paths
 */
const withoutTouch = () => {
  const cwd = join(import.meta.dirname, '..');
  return globSync('web/js/**/*.stories.mjs', { cwd }).filter(
    file => !/(['"`])touch\1/.test(readFileSync(join(cwd, file), 'utf8'))
  );
};

/**
 * A Vitest project that renders every story in headless Chromium, in one
 * theme at one of the viewports `preview.mjs` names, and fails on an error or
 * an axe violation.
 *
 * @param {'light' | 'dark'} theme - The theme the stories render in
 * @param {'small' | 'large'} viewport - The viewport they render at
 * @param {boolean} [touch] - Run the stories tagged for touch input
 * @returns {TestProjectInlineConfiguration} The project
 */
const project = (theme, viewport, touch = false) => ({
  extends: true,
  plugins: [
    markdownAssets(),
    storybookTest({
      configDir: import.meta.dirname,
      tags: touch ? { include: ['touch'] } : undefined,
      initialGlobals: {
        theme,
        viewport: { value: viewport, isRotated: false },
      },
    }),
  ],
  test: {
    name: `storybook-${theme}-${viewport}${touch ? '-touch' : ''}`,
    exclude: touch ? withoutTouch() : undefined,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        contextOptions: { hasTouch: touch },
        launchOptions: {
          executablePath:
            process.env.VESPIARY_CHROMIUM ??
            (process.env.VESPIARY_JOB_ID &&
            !process.env.CI &&
            existsSync('/opt/google/chrome/chrome')
              ? '/opt/google/chrome/chrome'
              : undefined),
        },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});

const workers = process.env.VESPIARY_STORYBOOK_WORKERS ?? '2';
if (!/^[1-9]\d{0,3}$/.test(workers)) {
  throw new Error(
    'VESPIARY_STORYBOOK_WORKERS must be a positive integer up to 9999'
  );
}

// Vite and Vitest read only a config file's default export.
export default defineConfig({
  // The browser packages the daemon serves, bundled up front: one found while
  // the tests run makes Vite reload the page under them.
  optimizeDeps: {
    include: [
      'preact/test-utils',
      ...VENDOR.flatMap(entry => (entry.specifier ? [entry.specifier] : [])),
    ],
  },
  // nodejs.org's four modes: light and dark, each on a phone and a desktop.
  test: {
    maxWorkers: Number(workers),
    testTimeout: 30000,
    sequence: { sequencer: StorySequencer },
    projects: [
      project('light', 'large'),
      project('light', 'small'),
      project('dark', 'large'),
      project('dark', 'small'),
      project('light', 'small', true),
    ],
  },
});
