import { useState } from 'preact/hooks';
import { expect, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { BoardCard } from '../../pages/orchestrator/board-card.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const TITLES = ['Running', 'Waiting for a person', 'Next', 'Landed'];

/**
 * @param {number} rows - Items in each section
 * @returns {string} A board as an orchestrator publishes it
 */
const boardText = rows =>
  [
    '# Board (about 10:49 UTC)',
    '**1.4.0-rc.2 is tagged on main (`4f1c9e2`) and installed.** The release\nnotes are ready, and CI is green on every platform.',
    ...TITLES.map(
      title =>
        `## ${title}\n\n${Array.from(
          { length: rows },
          (_, row) =>
            `- **${title} ${row + 1}**: what is left to do and what it waits for, in [its job](#/jobs/j_${row}).`
        ).join('\n')}`
    ),
  ].join('\n\n');

export const LONG = boardText(10);

/**
 * @param {string} text - The board's Markdown
 * @returns {any} GET /board, as the page loaded it
 */
const loaded = text => ({
  data: {
    text,
    sections: [],
    updatedAt: Date.now() - 240_000,
    updatedBy: 'token:orchestrator',
  },
  loading: false,
  error: null,
  reload: async () => {},
});

/** @type {Meta<typeof BoardCard>} */
export default {
  title: 'Orchestrator/BoardCard',
  component: BoardCard,
  args: { id: 'main', board: loaded(LONG) },
};

/**
 * @param {HTMLElement} canvasElement - Story root
 * @returns {HTMLElement} The board's text
 */
const textOf = canvasElement =>
  /** @type {HTMLElement} */ (canvasElement.querySelector('.board-text'));

/** @type {StoryObj<typeof BoardCard>} */
export const Short = {
  args: { board: loaded('Next up in the [Queue](#/queue).') },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Queue' })).toHaveAttribute(
      'target',
      '_blank'
    );
    await expect(canvas.getByText('the orchestrator')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /^Show/ })).toBeNull();
  },
};

/** @type {StoryObj<typeof BoardCard>} */
export const Long = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    const more = await canvas.findByRole('button', { name: 'Show more' });
    const text = textOf(canvasElement);
    const cut = text.clientHeight;
    await expect(cut).toBeLessThan(window.innerHeight);
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(more);
    const less = canvas.getByRole('button', { name: 'Show less' });
    await expect(text.clientHeight).toBe(text.scrollHeight);
    less.scrollIntoView();
    await userEvent.click(less);
    await waitFor(() => expect(text.clientHeight).toBe(cut));
    // The end of a long board is far below its start.
    await expect(text.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    await expect(text.getBoundingClientRect().top).toBeLessThan(
      window.innerHeight
    );
  },
};

/**
 * A board that gets a new item while somebody reads it.
 * @returns {VNode} Markup for the board card.
 */
const Live = () => {
  const [text, setText] = useState(LONG);
  return html`<${BoardCard} id="main" board=${loaded(text)} />
    <button type="button" onClick=${() => setText(`${text}\n- One more`)}>
      Update
    </button>`;
};

/** @type {StoryObj<typeof BoardCard>} */
export const LiveUpdate = {
  render: () => html`<${Live} />`,
  play: async ({ canvas, userEvent }) => {
    const update = canvas.getByRole('button', { name: 'Update' });
    await canvas.findByRole('button', { name: 'Show more' });
    await userEvent.click(update);
    await userEvent.click(canvas.getByRole('button', { name: 'Show more' }));
    await userEvent.click(update);
    await expect(canvas.getAllByText('One more')).toHaveLength(2);
    await expect(
      canvas.getByRole('button', { name: 'Show less' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof BoardCard>} */
export const FoundBelowTheCut = {
  play: async ({ canvas, canvasElement }) => {
    const more = await canvas.findByRole('button', { name: 'Show more' });
    const text = textOf(canvasElement);
    const links = [...text.querySelectorAll('a')];
    const below = links.filter(link => link.closest('[hidden="until-found"]'));
    await expect(below.length).toBeGreaterThan(10);
    // Tab passes over them to the button.
    below[0]?.focus();
    await expect(below[0]).not.toHaveFocus();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    const match = below.at(-1)?.closest('[hidden="until-found"]');
    match?.dispatchEvent(new Event('beforematch', { bubbles: true }));
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'));
    await expect(match).not.toHaveAttribute('hidden');
    await expect(below.at(-1)).toBeVisible();
  },
};
