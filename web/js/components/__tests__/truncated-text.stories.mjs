import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { JobTitle, TruncatedText } from '../truncated-text.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @type {Meta<typeof TruncatedText>} */
export default {
  title: 'Data/TruncatedText',
  component: TruncatedText,
  subcomponents: { JobTitle },
};

const title = `Release 🐝 日本語 — ${'Verify the dashboard on narrow screens '
  .repeat(8)
  .trim()}`;
const original = 'Fix Fix Fix round 4: Fix Fix Fix Fix round 3: Repair login';

/** @type {StoryObj<typeof TruncatedText>} */
export const Overflow = {
  render: () =>
    html`<div class="stack token-name">
      <${JobTitle} job=${{ title: 'Short' }} href="#short" />
      <${JobTitle} job=${{ title }} href="#long" />
      <${JobTitle} job=${{ title: original }} href="#nested" />
    </div>`,
  play: async ({ canvas }) => {
    const short = canvas.getByRole('link', { name: 'Short' });
    const long = canvas.getByRole('link', { name: title });
    await expect(getComputedStyle(long).whiteSpace).toBe('nowrap');
    await expect(long.scrollWidth).toBeGreaterThan(long.clientWidth);
    await expect(getComputedStyle(long).textOverflow).toBe('ellipsis');
    await userEvent.hover(short);
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.hover(long);
    await expect(canvas.getByRole('tooltip').textContent).toBe(title);
    await userEvent.keyboard('{Escape}');
    await userEvent.tab();
    await userEvent.tab();
    await expect(long).toHaveFocus();
    await waitFor(() =>
      expect(canvas.getByRole('tooltip').textContent).toBe(title)
    );
    await userEvent.tab();
    await expect(
      canvas.getByRole('link', { name: 'Repair login' })
    ).toHaveFocus();
    await waitFor(() =>
      expect(canvas.getByRole('tooltip').textContent).toBe(
        `Repair loginFull title: ${original}`
      )
    );
  },
};

/** @type {StoryObj<typeof TruncatedText>} */
export const Compact = {
  render: () => {
    const list = ['Build', title].map((name, i) => ({
      id: `j_${i}`,
      title: name,
      projectId: 'api',
      provider: 'codex',
      state: 'queued',
      createdAt: Date.now(),
      attempts: 0,
      maxAttempts: 1,
      position: i + 1,
      ...(i && {
        kind: 'review',
        priority: 3,
        relations: [
          { type: 'reviewOf', id: 'j_source', title: 'Source job', at: 1 },
          { type: 'rerunOf', id: 'j_old', title: 'Previous review', at: 1 },
          { type: 'references', id: 'j_same', title: name, at: 1 },
        ],
        autopilot: {
          round: 2,
          limit: 7,
          status: 'fixing',
          counts: [3, 1],
          trend: 'converging',
        },
      }),
    }));
    return html`<div class="token-name">
      <${JobsTable} active list=${list} projects=${[]} reload=${() => {}} />
    </div>`;
  },
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', { name: title });
    // A narrow list gives the title two lines before it cuts it.
    await expect(link.scrollHeight).toBeGreaterThan(link.clientHeight);
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(title);
    await userEvent.unhover(link);
    const review = canvas.getByRole('link', { name: 'Review' });
    await expect(review).toHaveAccessibleDescription(/Source job/);
    const priority = canvas.getByText('High');
    await expect(priority).toHaveAccessibleDescription(/Priority 3/);
    const name = 'Show 3 more job details';
    const more = canvas.getByRole('button', { name });
    for (const item of [review, more, priority]) {
      const rect = item.getBoundingClientRect();
      await expect(rect.top).toBeGreaterThanOrEqual(
        link.getBoundingClientRect().bottom
      );
      await expect(rect.top).toBeLessThan(more.getBoundingClientRect().bottom);
    }
    more.focus();
    await userEvent.keyboard('{Enter}');
    const panel = await canvas.findByRole('group', { name });
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(panel).toHaveTextContent('Round 2 of 7, awaiting fix');
    await expect(panel).toHaveTextContent('3 → 1 going down');
    await expect(
      within(panel).getByRole('link', { name: 'Previous review' })
    ).toBeVisible();
    const same = within(panel).getByRole('link', { name: /^This work/ });
    await expect(same).toHaveAttribute('href', '#/jobs/j_same');
    const lines = [...panel.querySelectorAll('dd')].map(
      cell => cell.getBoundingClientRect().height
    );
    await expect(Math.max(...lines)).toBeLessThan(30);
    await userEvent.keyboard('{Escape}');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(more).toHaveFocus();
  },
};

/** @type {StoryObj<typeof TruncatedText>} */
export const LongRelations = {
  render: () => {
    const relations = Array.from({ length: 64 }, (_, i) => ({
      type: 'dependsOn',
      id: `j_${i}`,
      title: `Dependency ${i + 1} — Verify the dashboard on narrow screens before release`,
      at: 1,
    }));
    const job = {
      id: 'j_release',
      title: 'Release',
      projectId: 'api',
      provider: 'codex',
      state: 'queued',
      createdAt: Date.now(),
      attempts: 0,
      maxAttempts: 1,
      relations,
    };
    return html`<${JobsTable}
      active
      list=${[job]}
      projects=${[]}
      reload=${() => {}}
    />`;
  },
  play: async ({ canvas }) => {
    const name = 'Show 63 more job details';
    await userEvent.click(canvas.getByRole('button', { name }));
    const panel = await canvas.findByRole('group', { name });
    const last = canvas.getByRole('link', { name: /^Dependency 64/ });
    // Nothing else shows the end of a title, so it wraps.
    await expect(last.scrollWidth).toBeLessThanOrEqual(last.clientWidth);
    await expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
    await expect(getComputedStyle(panel).overflowY).toBe('auto');
    panel.scrollTop = panel.scrollHeight;
    await waitFor(() => {
      expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        window.innerHeight
      );
      expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        panel.getBoundingClientRect().bottom
      );
    });
  },
};

/** @type {StoryObj<typeof TruncatedText>} */
export const Resizing = {
  render: () =>
    html`<div class="job-line">
      <${JobTitle}
        job=${{ title: 'Verify billing for workspace owners' }}
        href="#billing"
      />
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const link = canvas.getByRole('link');
    await expect(link.scrollWidth).toBe(link.clientWidth);
    const line = /** @type {HTMLElement} */ (link.parentElement);
    line.classList.add('job-project');
    await waitFor(() =>
      expect(link.scrollWidth).toBeGreaterThan(link.clientWidth)
    );
    await waitFor(() =>
      expect(
        canvasElement.querySelector('[role="tooltip"]')
      ).toBeInTheDocument()
    );
    await userEvent.hover(link);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      'Verify billing for workspace owners'
    );
    line.classList.remove('job-project');
    await waitFor(() =>
      expect(canvasElement.querySelector('[role="tooltip"]')).toBeNull()
    );
  },
};
