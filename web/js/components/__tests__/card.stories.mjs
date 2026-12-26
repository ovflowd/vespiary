import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ItemCard } from '../item-card.mjs';
import { Card } from '../ui/card.mjs';
import { DataTable } from '../ui/data-table.mjs';
import { expectCardPadding } from './card-padding.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Card>} */
export default {
  title: 'Layout/Card',
  component: Card,
  args: { title: 'Orchestrator' },
  render: args =>
    html`<${Card} ...${args}>
      <p>Claude Code, waiting for messages from chat.</p>
    <//>`,
};

/** @type {StoryObj<typeof Card>} */
export const Titled = {};

/** @type {StoryObj<typeof Card>} */
export const WithActions = {
  args: {
    actions: html`<button type="button" class="small">Restart</button>`,
  },
};

/** @type {StoryObj<typeof Card>} */
export const Untitled = {
  args: { title: undefined, label: 'Logs and result' },
};

/** @type {StoryObj<typeof Card>} */
export const EvenPadding = {
  render: () =>
    html`<div class="stack">
      <div class="grid">
        <${Card} title="Recent connections">
          <p class="muted small">No connection events yet.</p>
        <//>
        <${Card} title="Projects">
          <p>Import a repository to start queueing work.</p>
          <div class="row"><button type="button">Import project</button></div>
        <//>
        <${ItemCard} title="Team chat">
          <p>Waiting for a message.</p>
        <//>
      </div>
      <div class="overview-panels">
        <${Card} title="Running jobs">
          <div class="overview-scroll">
            <p class="muted small">Nothing is running.</p>
          </div>
        <//>
        <${Card} label="Status"><p>Connected</p><//>
      </div>
      <${DataTable} card=${true} caption="Projects" columns=${['Project']}>
        <tr>
          <td>Dashboard</td>
        </tr>
      <//>
      <${Card} title="Recent decisions" flush=${true}>
        <${DataTable} caption="Command gate" columns=${['Decision']}>
          <tr>
            <td>Allowed</td>
          </tr>
        <//>
      <//>
    </div>`,
  play: async ({ canvasElement }) => {
    const cards = canvasElement.querySelectorAll('.card');
    await expect(cards).toHaveLength(7);
    for (const card of cards) {
      await expectCardPadding(card);
    }
  },
};

/** @type {StoryObj<typeof Card>} */
export const Flush = {
  args: { flush: true, title: 'Edge to edge' },
  render: args =>
    html`<${Card} ...${args}>
      <div class="table-wrap">
        <table>
          <caption class="sr-only">
            Nodes
          </caption>
          <thead>
            <tr>
              <th scope="col">Node</th>
              <th scope="col">State</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>hive-1</td>
              <td>up</td>
            </tr>
          </tbody>
        </table>
      </div>
    <//>`,
};
