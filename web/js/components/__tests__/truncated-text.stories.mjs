import { expect, userEvent, waitFor } from 'storybook/test';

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
    long.focus();
    await waitFor(() =>
      expect(canvas.getByRole('tooltip').textContent).toBe(title)
    );
    canvas.getByRole('link', { name: 'Repair login' }).focus();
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
        metadata: { rerunOf: 'j_old' },
        autopilot: { round: 2, limit: 7, status: 'fixing' },
      }),
    }));
    return html`<div class="token-name">
      <${JobsTable} active list=${list} projects=${[]} reload=${() => {}} />
    </div>`;
  },
  play: async ({ canvas, canvasElement }) => {
    const summary = await canvas.findByRole('button', { name: '+4' });
    const link = canvas.getByRole('link', { name: title });
    await expect(link.scrollWidth).toBeGreaterThan(link.clientWidth);
    const rows = canvasElement.querySelectorAll('tbody tr');
    await expect(rows[0].clientHeight).toBe(rows[1].clientHeight);
    await expect(
      Math.abs(
        summary.getBoundingClientRect().top - link.getBoundingClientRect().top
      )
    ).toBeLessThan(6);
    summary.focus();
    await waitFor(() =>
      expect(canvas.getByRole('tooltip')).toHaveTextContent(
        'Review loop: round 2/7, awaiting fix · rerun · review · Priority 3'
      )
    );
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
