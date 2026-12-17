import { html } from '../../lib/html.mjs';
import { Card } from '../ui.mjs';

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
