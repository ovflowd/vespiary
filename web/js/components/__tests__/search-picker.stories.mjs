import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { IntegrationIcon } from '../integration-icon.mjs';
import { SearchPicker } from '../search-picker.mjs';
import { Empty } from '../ui/empty.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Fictional repositories and remotes, one of them not usable yet. */
const OPTIONS = [
  { id: 'web', kind: 'github', name: 'acme/acme-web', line: 'GitHub · acme' },
  { id: 'api', kind: 'gitlab', name: 'acme/billing-api', line: 'GitLab · ops' },
  {
    id: 'nas',
    kind: 'sftp',
    name: 'web-prod',
    line: 'Pin its host key first',
    disabled: true,
  },
  { id: 'docs', kind: 'gitea', name: 'acme/docs-site', line: 'Gitea · home' },
];

/**
 * A picker that filters the options by what is typed and shows the last
 * one picked.
 *
 * @param {{ query: string }} props - What is typed at first
 * @returns {any} The picker and the pick
 */
const Filtering = ({ query: initial }) => {
  const [query, setQuery] = useState(initial);
  const [picked, setPicked] = useState('');
  const options = OPTIONS.filter(option =>
    option.name.includes(query.trim().toLowerCase())
  );

  return html`<${SearchPicker}
      label="Search repositories"
      placeholder="owner/name"
      query=${query}
      onQuery=${setQuery}
      options=${options}
      listLabel="Repositories"
      renderOption=${(/** @type {any} */ option) =>
        html`<span class="with-icon">
          <${IntegrationIcon} kind=${option.kind} size="small" />
          <span
            ><strong>${option.name}</strong>
            <span class="muted small">${option.line}</span></span
          >
        </span>`}
      onPick=${(/** @type {any} */ option) => setPicked(option.name)}
      empty=${html`<${Empty} title=${`Nothing matches “${query}”`} />`}
    />
    <p>Picked: <output>${picked || 'nothing'}</output></p>`;
};

/**
 * The search box of a story.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {HTMLInputElement} The combobox
 */
const box = root =>
  /** @type {HTMLInputElement} */ (root.querySelector('[role="combobox"]'));

/** @type {Meta<typeof SearchPicker>} */
export default {
  title: 'Forms/SearchPicker',
  component: SearchPicker,
  args: { query: '' },
  render: args => html`<${Filtering} query=${args.query} />`,
};

/**
 * Every option, the first active; one cannot be picked.
 *
 * @type {StoryObj<typeof SearchPicker>}
 */
export const Options = {};

/** @type {StoryObj<typeof SearchPicker>} */
export const Filtered = { args: { query: 'acme' } };

/** @type {StoryObj<typeof SearchPicker>} */
export const NoMatches = {
  args: { query: 'mobile' },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('[role="listbox"]')).toBeNull();
    await expect(box(canvasElement).getAttribute('aria-expanded')).toBe(
      'false'
    );
  },
};

/**
 * The arrow keys move the active option past the one that cannot be picked,
 * focus staying in the box, and Enter picks it.
 *
 * @type {StoryObj<typeof SearchPicker>}
 */
export const KeyboardPick = {
  play: async ({ canvasElement }) => {
    const input = box(canvasElement);
    await userEvent.click(input);
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expect(input).toHaveFocus();
    const active = canvasElement.ownerDocument.getElementById(
      input.getAttribute('aria-activedescendant') ?? ''
    );
    await expect(active?.getAttribute('aria-selected')).toBe('true');
    await expect(active?.textContent).toContain('acme/docs-site');
    await userEvent.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    await waitFor(() =>
      expect(canvasElement.querySelector('output')?.textContent).toBe(
        'acme/billing-api'
      )
    );
  },
};

/** @type {StoryObj<typeof SearchPicker>} */
export const TypingFilters = {
  play: async ({ canvasElement }) => {
    const input = box(canvasElement);
    await userEvent.type(input, 'docs');
    await waitFor(() =>
      expect(canvasElement.querySelectorAll('[role="option"]')).toHaveLength(1)
    );
    await userEvent.keyboard('{Enter}');
    await expect(canvasElement.querySelector('output')?.textContent).toBe(
      'acme/docs-site'
    );
    await userEvent.keyboard('{Escape}');
    await expect(input.value).toBe('');
  },
};

/** @type {StoryObj<typeof SearchPicker>} */
export const ClickPicks = {
  play: async ({ canvasElement }) => {
    const options = canvasElement.querySelectorAll('[role="option"]');
    await userEvent.click(/** @type {HTMLElement} */ (options[2]));
    await expect(canvasElement.querySelector('output')?.textContent).toBe(
      'nothing'
    );
    await userEvent.click(/** @type {HTMLElement} */ (options[0]));
    await expect(canvasElement.querySelector('output')?.textContent).toBe(
      'acme/acme-web'
    );
  },
};
