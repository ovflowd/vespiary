import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import {
  ReleaseBrowser,
  ReleaseButton,
  UpgradeNotes,
} from '../release-history.mjs';
import { ReleaseNotes } from '../release-notes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof ReleaseNotes>} */
export default {
  title: 'Updates/ReleaseNotes',
  component: ReleaseNotes,
  subcomponents: { ReleaseBrowser, ReleaseButton, UpgradeNotes },
  args: { installed: '1.2.0', repo: 'ovflowd/vespiary', searchable: true },
};

const latest = {
  version: '1.3.0',
  date: '2026-12-20',
  url: 'https://github.com/ovflowd/vespiary/releases/tag/v1.3.0',
  notes:
    '### Added\n- **Search** for jobs (#42)\n### Changed\n- Faster previews in abc1234\n### Fixed\n- Correct wrapping on mobile\n### Security\n- Restrict access to private projects [#74](https://github.com/ovflowd/vespiary/pull/74)',
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const LongChangelog = {
  args: {
    releases: [
      latest,
      ...Array.from({ length: 10 }, (_, i) => ({
        version: i === 0 ? '1.2.0' : `1.1.${10 - i}`,
        notes: '- Improved keyboard navigation',
      })),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('New')).toBeVisible();
    await expect(canvas.getByRole('link', { name: '#74' })).toHaveClass(
      'md-reference'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Show 10 earlier versions' })
    );
    await expect(canvas.getByText('Current')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const SecurityEntries = {
  args: {
    releases: [latest, { version: '1.2.0', notes: '- Patch CVE-2026-1234' }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Only security fixes'));
    await expect(canvas.queryByText('Added')).toBeNull();
    await expect(canvas.getByText(/Patch CVE/)).toBeVisible();
    await userEvent.type(
      canvas.getByPlaceholderText('Search release notes'),
      'private'
    );
    await waitFor(() => expect(canvas.queryByText(/Patch CVE/)).toBeNull());
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const NoNotes = {
  args: { releases: [{ version: '1.2.0' }], searchable: false },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const AgentHistory = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ releases: [latest] });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${ReleaseBrowser}
      nodes=${[{ name: 'Local', id: 'local', report: { items: [{ id: 'agent:codex', label: 'Codex', installed: '1.2.0', latest: '1.3.0' }] } }]}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(
      canvas.getByRole('combobox'),
      'Local · Codex 1.2.0'
    );
    const heading = await awaitedHeading(canvasElement);
    await expect(heading).toBeVisible();
  },
};

/** @param {HTMLElement} element - Rendered story */
const awaitedHeading = element =>
  within(element).findByText(/What's new since your version/);

/** @type {StoryObj<typeof ReleaseNotes>} */
export const AfterUpgrade = {
  beforeEach: () => {
    const previous = status.value;
    const key = 'vespiary.last-version.story';
    localStorage.setItem(key, '1.2.0');
    status.value = /** @type {any} */ ({
      node: { id: 'story', version: '1.3.0' },
    });
    const request = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(`## 1.3.0 (2026-12-20)\n${latest.notes}`)
    );
    return () => {
      request.mockRestore();
      status.value = previous;
      localStorage.removeItem(key);
    };
  },
  render: () => html`<${UpgradeNotes} />`,
  play: async ({ canvasElement }) => {
    const heading = await awaitedHeading(canvasElement);
    await expect(heading).toBeVisible();
    await expect(within(canvasElement).getByText('Current')).toBeVisible();
  },
};
