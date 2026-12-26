import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ActionsCell } from '../row-actions.mjs';
import { RowCards } from '../row-cards.mjs';
import { Badge } from '../ui/badge.mjs';
import { ACTIONS_COLUMN } from '../ui/data-table.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const ROWS = [
  { name: 'build-1', state: 'Online', tone: 'ok', address: '10.0.20.14' },
  {
    name: 'a-node-with-a-long-name.example.org',
    state: 'Offline',
    tone: 'warn',
    address: '2001:db8:85a3:8d3:1319:8a2e:370:7348',
  },
];

const table = html`<${RowCards}
  card
  caption="Nodes"
  columns=${['Node', 'State', 'Address', 'Platform', ACTIONS_COLUMN]}
>
  ${ROWS.map(
    row =>
      html`<tr key=${row.name}>
        <th scope="row">${row.name}</th>
        <td class="row-state">
          <${Badge} tone=${row.tone}>${row.state}<//>
        </td>
        <td data-label="Address">${row.address}</td>
        <td class="row-extra">Linux</td>
        <${ActionsCell}>
          <button type="button" class="small">Test</button>
        <//>
      </tr>`
  )}
<//>`;

/** @type {Meta<typeof RowCards>} */
export default {
  title: 'Data/RowCards',
  component: RowCards,
  render: () => table,
};

/**
 * Nothing scrolls to the side, and the name, the state and the actions of a
 * row are in view together.
 *
 * @type {NonNullable<StoryObj<typeof RowCards>['play']>}
 */
const fits = async ({ canvas, canvasElement }) => {
  const wrap = /** @type {HTMLElement} */ (
    canvasElement.querySelector('.table-wrap')
  );
  await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
  const edge = wrap.getBoundingClientRect();
  for (const row of canvas.getAllByRole('row').slice(1)) {
    for (const part of row.querySelectorAll('th, .badge, button')) {
      const box = part.getBoundingClientRect();
      await expect(box.left).toBeGreaterThanOrEqual(edge.left);
      await expect(box.right).toBeLessThanOrEqual(edge.right);
    }
  }
};

/** @type {StoryObj<typeof RowCards>} */
export const Default = { play: fits };

/**
 * Where the columns have no room, whatever the window's width: a card per
 * row, its address behind its label and its platform left out.
 *
 * @type {StoryObj<typeof RowCards>}
 */
export const Narrow = {
  render: () => html`<div class="grid">${table}</div>`,
  play: async context => {
    await fits(context);
    const { canvas } = context;
    await expect(canvas.getAllByText('Linux')[0]).not.toBeVisible();
    const [first] = canvas.getAllByRole('row').slice(1);
    const name = first.querySelector('th')?.getBoundingClientRect();
    const state = first.querySelector('.badge')?.getBoundingClientRect();
    const button = first.querySelector('button')?.getBoundingClientRect();
    await expect(state?.top).toBeLessThan(Number(name?.bottom));
    await expect(button?.top).toBeGreaterThan(Number(name?.bottom));
  },
};
