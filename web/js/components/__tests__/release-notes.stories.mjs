import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { ReleaseButton, UpgradeNotes } from '../release-history.mjs';
import { ReleaseNotes } from '../release-notes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof ReleaseNotes>} */
export default {
  title: 'Updates/ReleaseNotes',
  component: ReleaseNotes,
  subcomponents: { ReleaseButton, UpgradeNotes },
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
    const date = canvas.getByText(/2026/, { selector: 'time' });
    await expect(date).toHaveTextContent(/20/);
    await expect(date).not.toHaveTextContent(/:/);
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
    await userEvent.click(canvas.getByLabelText('Security fixes only'));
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

/**
 * @param {any[]} releases - Mock upstream response
 * @returns {{ beforeEach: () => () => void; render: () => any; play: ({ canvasElement }: { canvasElement: HTMLElement }) => Promise<void> }} The api and releases.
 */
const updateStory = releases => ({
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ releases });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${ReleaseButton}
      item=${{ state: 'outdated', id: 'agent:codex', label: 'Codex', installed: '1.2.0', latest: '1.3.0' }}
    />`,
  /** @param {{canvasElement:HTMLElement}} context - Rendered story */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Codex release notes' })
    );
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Upstream changelog' })
    ).toHaveAttribute('href', 'https://github.com/openai/codex/releases');
  },
});

const update = updateStory([
  { version: '1.2.0' },
  { ...latest, notes: '- Faster **previews**' },
  { version: '1.4.0' },
]);

/** @type {StoryObj<typeof ReleaseNotes>} */
export const UpdateWithNotes = {
  ...update,
  play: async context => {
    await update.play(context);
    const canvas = within(context.canvasElement);
    const note = await canvas.findByText('previews');
    await expect(note.tagName).toBe('STRONG');
    await expect(canvas.queryByText('1.4.0')).toBeNull();
    await expect(canvas.queryByText('Current')).toBeNull();
    const opened = await canvas.findByRole('dialog');
    const dialog = within(opened);
    await expect(dialog.getAllByRole('heading')[0]).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getByRole('button', { name: 'Close' })).toHaveFocus();
    await userEvent.tab();
    await expect(
      canvas.getByRole('link', { name: 'Upstream changelog' })
    ).toHaveFocus();
    await userEvent.click(canvas.getByRole('button', { name: 'Close' }));
    await expect(
      canvas.getByRole('button', { name: 'Codex release notes' })
    ).toHaveFocus();
    await update.play(context);
    await awaitedHeading(context.canvasElement);
    canvas
      .getByRole('dialog')
      .dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() =>
      expect(
        canvas.getByRole('button', { name: 'Codex release notes' })
      ).toHaveFocus()
    );
    await update.play(context);
    await awaitedHeading(context.canvasElement);
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const PackageUpdate = {
  ...update,
  render: () =>
    html`<${ReleaseButton}
      item=${{ state: 'outdated', id: 'agent:codex', label: 'Codex', install: 'package', installed: '1.2.0-1', latest: '1.3.0-1' }}
    />`,
  play: async context => {
    await update.play(context);
    const canvas = within(context.canvasElement);
    await canvas.findByText('previews');
    await expect(canvas.getByText('New')).toBeVisible();
    await expect(canvas.queryByText('1.2.0')).toBeNull();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const SecurityRelease = {
  ...updateStory([{ ...latest, notes: '- Patch CVE-2026-1234' }]),
  play: async context => {
    await update.play(context);
    const badge = await within(context.canvasElement).findByText('Security');
    await expect(badge).toBeVisible();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const LongNotes = {
  ...updateStory([
    latest,
    ...Array.from({ length: 12 }, (_, i) => ({
      version: `1.2.${i + 1}`,
      date: '2026-12-15',
      notes: '- Improved keyboard navigation',
    })),
  ]),
  play: async context => {
    await update.play(context);
    await awaitedHeading(context.canvasElement);
    const canvas = within(context.canvasElement);
    await expect(
      canvas
        .getByText('1.2.12')
        .compareDocumentPosition(canvas.getByText('1.2.1'))
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await expect(canvas.getByLabelText('Security fixes only')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const Loading = {
  ...update,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(
      () => new Promise(() => {})
    );
    return () => get.mockRestore();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const LoadError = {
  ...update,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockRejectedValue(new Error('Offline'));
    return () => get.mockRestore();
  },
  play: async context => {
    await update.play(context);
    const error = await within(context.canvasElement).findByText(
      /Could not load release notes/
    );
    await expect(error).toBeVisible();
  },
};

/** @type {StoryObj<typeof ReleaseNotes>} */
export const NoNotesAvailable = {
  ...updateStory([]),
  play: async context => {
    await update.play(context);
    const empty = await within(context.canvasElement).findByText(
      'No release notes supplied.'
    );
    await expect(empty).toBeVisible();
  },
};

/**
 * @param {HTMLElement} element - Rendered story
 * @returns {Promise<HTMLElement>} Promise for the matching control once it appears in the story.
 */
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
    const heading = await within(canvasElement).findByText(
      /What's new since your version/
    );
    await expect(heading).toBeVisible();
    await expect(within(canvasElement).getByText('Current')).toBeVisible();
  },
};
