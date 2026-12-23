import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import { searchSettings, settingsIndex } from '../../lib/settings-search.mjs';
import { SchemaForm, SettingsMatches } from '../schema-form.mjs';
import { SettingsNav, SettingsSearch } from '../settings-nav.mjs';
import { Card } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A JSON Schema object of the given properties.
 *
 * @param {Record<string, any>} properties - The properties
 * @returns {any} The schema
 */
const object = properties => ({ type: 'object', properties });

const text = { type: 'string' };
const list = { type: 'array', items: text };

/** Sections shaped like the daemon's, a few fields each. */
const SECTIONS = {
  dashboard: object({ enabled: text }),
  messaging: object({ enabled: text }),
  orchestrator: object({ enabled: text }),
  executor: object({ enabled: text }),
  runners: object({ enabled: text }),
  gitPolicy: object({ enabled: text }),
  mergeQueue: object({ enabled: text }),
  security: object({ enabled: text }),
  requests: object({ enabled: text }),
  updates: object({ enabled: text }),
  cluster: object({ enabled: text }),
  instance: object({ name: text, publicUrl: text, timezone: text }),
  swarm: object({ provider: text, maxConcurrentJobs: { type: 'integer' } }),
  providers: object({
    claude: object({
      enabled: { type: 'boolean' },
      extraArgs: list,
      permissionMode: { type: 'string', enum: ['auto', 'plan'] },
    }),
    codex: object({ enabled: { type: 'boolean' }, extraArgs: list }),
  }),
  janitor: object({ logRetentionDays: { type: 'integer' } }),
};
const NAMES = Object.keys(SECTIONS);
const INDEX = settingsIndex(SECTIONS);

/** Values of the Claude provider, shown in the form. */
const CLAUDE = {
  enabled: true,
  extraArgs: ['--verbose'],
  permissionMode: 'auto',
};

/**
 * The settings menu with its search, and the Claude provider's form with
 * the settings it matched marked.
 *
 * @param {{ query: string }} props - What is typed at first
 * @returns {any} The menu and the form
 */
const Menu = ({ query: initial }) => {
  const [query, setQuery] = useState(initial);
  const [current, select] = useState('providers');
  const matches = searchSettings(INDEX, NAMES, query);

  return html`<div class="settings-menu">
    <div class="settings-sidebar">
      <${SettingsSearch}
        query=${query}
        onQuery=${setQuery}
        matches=${matches}
      />
      <${SettingsNav}
        names=${NAMES}
        current=${current}
        matches=${matches}
        onChange=${select}
      />
    </div>
    <div
      role="tabpanel"
      id=${`panel-settings-${current}`}
      aria-labelledby=${`tab-settings-${current}`}
    >
      <${Card} title=${humanize(current)}>
        ${
          current === 'providers' &&
          html` <${SettingsMatches.Provider}
            value=${matches?.paths ?? new Set()}
          >
            <${SchemaForm}
              section="providers.claude"
              schema=${SECTIONS.providers.properties.claude}
              value=${CLAUDE}
              onChange=${() => {}}
            />
          <//>`
        }
      <//>
    </div>
  </div>`;
};

/**
 * The search box of a story.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {HTMLInputElement} The search box
 */
const box = root =>
  /** @type {HTMLInputElement} */ (root.querySelector('input[type="search"]'));

/**
 * The section names the menu shows.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {string[]} The links' text
 */
const shown = root =>
  [...root.querySelectorAll("[role='tab']")].map(
    link => link.textContent ?? ''
  );

/** @type {Meta<typeof SettingsSearch>} */
export default {
  title: 'Navigation/SettingsSearch',
  component: SettingsSearch,
  subcomponents: { SettingsNav },
  args: { query: '' },
  render: args => html`<${Menu} query=${args.query} />`,
};

/** @type {StoryObj<typeof SettingsSearch>} */
export const Wide = {
  globals: { viewport: { value: 'large' } },
};

/** @type {StoryObj<typeof SettingsSearch>} */
export const Narrow = {
  globals: { viewport: { value: 'compact' } },
};

/** @type {StoryObj<typeof SettingsSearch>} */
export const ManyBadges = { args: { query: 'enabled' } };

/** @type {StoryObj<typeof SettingsSearch>} */
export const ActiveSection = {
  play: async ({ canvasElement: root }) => {
    const picker = /** @type {HTMLSelectElement} */ (
      root.querySelector('.vertical-tabs select')
    );
    const active = () => root.querySelector('[aria-current="page"]');
    await expect(active()).toHaveTextContent('Providers');
    if (picker.offsetWidth) {
      await userEvent.selectOptions(picker, 'settings-executor');
    } else {
      const tab = /** @type {HTMLElement} */ (active());
      tab.focus();
      await userEvent.keyboard('{ArrowDown}');
      await expect(active()).toHaveFocus();
    }
    await expect(active()).toHaveTextContent('Executor');
    await expect(picker.value).toBe('settings-executor');
  },
};

/**
 * Only the sections with a match, each with its count; the matching
 * settings are marked.
 *
 * @type {StoryObj<typeof SettingsSearch>}
 */
export const Matches = {
  args: { query: 'extraArgs' },
  play: async ({ canvasElement }) => {
    await expect(shown(canvasElement)).toEqual(['Providers, 2 matches']);
    await expect(
      canvasElement.querySelector('[role="status"]')
    ).toHaveTextContent('2 settings in 1 section.');
    await expect(
      canvasElement.querySelector('.setting-match')?.getAttribute('data-path')
    ).toBe('providers.claude.extraArgs');
  },
};

/** @type {StoryObj<typeof SettingsSearch>} */
export const NoMatches = {
  args: { query: 'kubernetes' },
  play: async ({ canvasElement }) => {
    await expect(shown(canvasElement)).toEqual(['Providers']);
    await expect(canvasElement).toHaveTextContent('vespiary config get');
    await expect(
      canvasElement.querySelector('[role="status"]')
    ).toHaveTextContent('No settings match.');
  },
};

/**
 * `/` focuses the search, typing filters the menu, and Escape clears it.
 *
 * @type {StoryObj<typeof SettingsSearch>}
 */
export const Keyboard = {
  play: async ({ canvasElement }) => {
    const input = box(canvasElement);
    const link = /** @type {HTMLElement} */ (
      canvasElement.querySelector("[role='tab']")
    );
    // The shortcut is listened for once the menu has rendered.
    await waitFor(async () => {
      link.focus();
      await userEvent.keyboard('/');
      await expect(input).toHaveFocus();
    });
    await expect(input.value).toBe('');
    await userEvent.keyboard('retention');
    await waitFor(() =>
      expect(shown(canvasElement)).toEqual([
        'Providers',
        'Git Policy',
        'Janitor, 1 match',
      ])
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(shown(canvasElement)).toHaveLength(NAMES.length)
    );
  },
};

/**
 * Moving on from a section the search does not match takes that section out
 * of the list, and the focus stays on the section it moved to.
 *
 * @type {StoryObj<typeof SettingsSearch>}
 */
export const KeyboardFromUnmatched = {
  // Phones show the sections in a native select.
  globals: { viewport: { value: 'large', isRotated: false } },
  args: { query: 'retention' },
  play: async ({ canvasElement }) => {
    const [open] = canvasElement.querySelectorAll("[role='tab']");
    /** @type {HTMLElement} */ (open).focus();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() =>
      expect(shown(canvasElement)).toEqual(['Git Policy', 'Janitor, 1 match'])
    );
    await expect(document.activeElement).toHaveAttribute(
      'data-tab',
      'settings-gitPolicy'
    );
  },
};
