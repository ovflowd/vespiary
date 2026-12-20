import { useState } from 'preact/hooks';
import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { FollowupsPage } from '../../pages/followups.mjs';

export default {
  title: 'Jobs/ReviewFollowups',
  component: FollowupsPage,
};

const item = {
  id: 'a'.repeat(64),
  project: 'Dashboard',
  workId: 'j_work',
  reviewId: 'j_review',
  rule: 'concurrent-actors',
  fileUrl: 'https://github.com/example/dashboard/blob/main/editor.mjs#L12',
  finding: {
    class: 'stale-write',
    severity: 'medium',
    location: { file: 'editor.mjs', line: 12 },
    suggestion: 'Preserve the draft when the server reports a conflict.',
    reproduction: 'Edit the same draft in two tabs and save both.',
  },
};

/** @type {import('@storybook/preact-vite').StoryObj} */
export const Registered = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ items: [item] });
    return () => get.mockRestore();
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    const file = await canvas.findByRole('link', { name: 'editor.mjs:12' });
    await expect(file).toHaveAttribute('href', item.fileUrl);
    await expect(canvas.getByRole('link', { name: 'Work item' })).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Review report' })
    ).toBeVisible();
  },
};

const detail = {
  ...item,
  finding: { ...item.finding, suggestion: 'Verify the saved draft.' },
};

function FollowupsNavigation() {
  const [id, setId] = useState(/** @type {string|undefined} */ (undefined));
  return html`
    ${!id && html`<button onClick=${() => setId(item.id)}>Open follow-up</button>`}
    <div
      onClick=${(/** @type {MouseEvent} */ event) => {
        if (
          event.target instanceof HTMLAnchorElement &&
          event.target.textContent === 'All follow-ups'
        ) {
          event.preventDefault();
          setId(undefined);
        }
      }}
    >
      <${FollowupsPage} id=${id} />
    </div>
  `;
}

/** @type {import('@storybook/preact-vite').StoryObj} */
export const RouteNavigation = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === `/followups/${item.id}` ? detail : { items: [item] }
    );
    return () => get.mockRestore();
  },
  render: () => html`<${FollowupsNavigation} />`,
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText(item.finding.suggestion);
    for (const [role, label, expected] of [
      ['button', 'Open follow-up', detail.finding.suggestion],
      ['link', 'All follow-ups', item.finding.suggestion],
    ]) {
      await userEvent.click(canvas.getByRole(role, { name: label }));
      const finding = await canvas.findByText(expected);
      await expect(finding).toBeVisible();
    }
  },
};
