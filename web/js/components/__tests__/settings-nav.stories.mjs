import { useState } from 'preact/hooks';
import { expect, fireEvent, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import { searchSettings, settingsIndex } from '../../lib/settings-search.mjs';
import { SchemaForm, SettingsMatches } from '../schema-form.mjs';
import { SettingsNav, SettingsSearch } from '../settings-nav.mjs';
import { Card } from '../ui/card.mjs';
import { main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Markup } from '../../types.d.ts' */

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
  standingApprovals: object({}),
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
 * @param {{ query: string, section?: string }} props - What is typed at first
 * and the open section
 * @returns {any} The menu and the form
 */
const Menu = ({ query: initial, section = 'providers' }) => {
  const [query, setQuery] = useState(initial);
  const [current, select] = useState(section);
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
  decorators: [main],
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
    await expect(active()).toHaveTextContent('Agents');
    if (picker.offsetWidth) {
      await userEvent.selectOptions(picker, 'settings-messaging');
    } else {
      const tab = /** @type {HTMLElement} */ (active());
      tab.focus();
      await userEvent.keyboard('{ArrowDown}');
      await expect(active()).toHaveFocus();
    }
    await expect(active()).toHaveTextContent('Messaging');
    await expect(picker.value).toBe('settings-messaging');
  },
};

/**
 * What the integrations of a kind share has a group of its own, and no
 * section is listed twice.
 *
 * @type {StoryObj<typeof SettingsSearch>}
 */
export const IntegrationsGroup = {
  play: async ({ canvasElement }) => {
    const menu = canvasElement.querySelector('.vertical-tabs select');
    /**
     * @param {string} selector - Options of the narrow menu
     * @returns {string[]} The option labels.
     */
    const options = selector =>
      [...(menu?.querySelectorAll(selector) ?? [])].map(
        option => option.textContent
      );
    await expect(options('[label="Integrations"] option')).toEqual([
      'Agents',
      'Messaging',
      'Runners',
    ]);
    await expect(options('option').toSorted()).toEqual(
      NAMES.map(humanize).toSorted()
    );
    await expect(shown(canvasElement)).toEqual(options('option'));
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
    await expect(shown(canvasElement)).toEqual(['Agents, 2 matches']);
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
    await expect(shown(canvasElement)).toEqual(['Agents']);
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
        'Agents',
        'Git policy',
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
      expect(shown(canvasElement)).toEqual(['Git policy', 'Janitor, 1 match'])
    );
    await expect(document.activeElement).toHaveAttribute(
      'data-tab',
      'settings-gitPolicy'
    );
  },
};

/** On a low screen the menu scrolls to the open section, and every section has
 * a place in a group.
 * @type {StoryObj<typeof SettingsSearch>} */
export const LowScreen = {
  globals: { viewport: { value: 'large' } },
  render: () =>
    html`<style>
        .settings-sidebar {
          max-height: 20rem;
        }
      </style>
      <${Menu} query="" section="cluster" />`,
  play: async ({ canvasElement: root }) => {
    const groups = [...root.querySelectorAll('.tab-group')];
    await expect(groups.map(group => group.textContent)).not.toContain('Other');
    const tab = /** @type {HTMLElement} */ (
      root.querySelector('[aria-current="page"]')
    );
    if (tab.offsetWidth) {
      const menu = /** @type {HTMLElement} */ (
        tab.closest('.settings-sidebar')
      );
      await expect(menu.scrollHeight).toBeGreaterThan(menu.clientHeight);
      await expect(tab.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        menu.getBoundingClientRect().bottom + 1
      );
    }
  },
};

const changeCpu = fn();

/** @returns {Markup} CPU limits that follow what is typed */
const CpuLimits = () => {
  const [value, setValue] = useState({ cpuQuota: '350%', cpuCores: 2 });
  changeCpu.mockImplementation(setValue);
  return html`<${SchemaForm}
    section="executor.limits"
    schema=${object({ cpuQuota: { anyOf: [text, { type: 'null' }] }, cpuCores: { type: 'number' } })}
    value=${value}
    onChange=${changeCpu}
  />`;
};

/** @type {StoryObj<typeof SettingsSearch>} */
export const NodeCpu = {
  render: () => html`<${CpuLimits} />`,
  play: async ({ canvas }) => {
    const cap = canvas.getByLabelText('Maximum CPU cores per job');
    await expect(cap).toHaveValue(3.5);
    await expect(
      canvas.getByLabelText('Default CPU cores per job')
    ).toHaveValue(2);
    await userEvent.clear(cap);
    // userEvent itself shortens 1.0, on the way to 1.05.
    fireEvent.input(cap, { target: { value: '1.0' } });
    await new Promise(requestAnimationFrame);
    await expect(/** @type {HTMLInputElement} */ (cap).value).toBe('1.0');
    fireEvent.input(cap, { target: { value: '1.05' } });
    await expect(changeCpu).toHaveBeenLastCalledWith({
      cpuQuota: '105%',
      cpuCores: 2,
    });
  },
};
