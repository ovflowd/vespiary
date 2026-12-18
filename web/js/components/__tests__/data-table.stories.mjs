import { html } from '../../lib/html.mjs';
import { ActionButton } from '../buttons.mjs';
import { Icon } from '../icons.mjs';
import { ActionsCell, RowActions } from '../row-actions.mjs';
import { ACTIONS_COLUMN, DataTable, StateBadge, Time } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

const JOBS = [
  { id: 'j_1', title: 'Move CI to Node 26', state: 'running', tokens: 18_204 },
  { id: 'j_2', title: 'Fix the login redirect', state: 'queued', tokens: 0 },
  { id: 'j_3', title: 'Bump uPlot', state: 'failed', tokens: 2_310 },
];

/**
 * The rows of the example table.
 *
 * @param {{ actions?: boolean }} options - Whether rows end in actions
 * @returns {any} The rows
 */
const rows = ({ actions = false } = {}) =>
  JOBS.map(
    (job, index) =>
      html`<tr>
        <th scope="row">${job.title}</th>
        <td><${StateBadge} state=${job.state} /></td>
        <td class="num">${job.tokens.toLocaleString('en')}</td>
        <td><${Time} at=${Date.now() - (index + 1) * 7 * MINUTE} /></td>
        ${
          actions
            ? html`<${ActionsCell}>
                <${ActionButton} class="small" onClick=${() => {}}>Retry<//>
                <${ActionButton}
                  class="small icon danger"
                  label=${`Delete ${job.title}`}
                  onClick=${() => {}}
                  ><${Icon} name="trash"
                /><//>
              <//>`
            : null
        }
      </tr>`
  );

const COLUMNS = ['Job', 'State', { label: 'Tokens', class: 'num' }, 'Created'];

/** @type {Meta<typeof DataTable>} */
export default {
  title: 'Data/DataTable',
  component: DataTable,
  subcomponents: { ActionsCell, RowActions },
  args: { caption: 'Jobs', columns: COLUMNS },
  render: args => html`<${DataTable} ...${args}>${rows()}<//>`,
};

/** @type {StoryObj<typeof DataTable>} */
export const Plain = {};

/** @type {StoryObj<typeof DataTable>} */
export const InACard = { args: { card: true } };

/** @type {StoryObj<typeof DataTable>} */
export const WithRowActions = {
  args: { card: true, columns: [...COLUMNS, ACTIONS_COLUMN] },
  render: args => html`<${DataTable} ...${args}>${rows({ actions: true })}<//>`,
};

/** @type {StoryObj<typeof DataTable>} */
export const SkippedColumn = {
  args: { columns: ['Job', 'State', null, 'Created'] },
  render: args =>
    html`<${DataTable} ...${args}>
      <tr>
        <th scope="row">Move CI to Node 26</th>
        <td><${StateBadge} state="running" /></td>
        <td><${Time} at=${Date.now() - MINUTE} /></td>
      </tr>
    <//>`,
};

/** @type {StoryObj<typeof DataTable>} */
export const ActionsOutsideATable = {
  render: () =>
    html`<${RowActions}>
      <button type="button" class="small">Park</button>
      <button type="button" class="small danger">Cancel</button>
    <//>`,
};

/**
 * Rows to pick, as the queue's history offers them: some picked, so the box
 * heading the column shows a partial selection.
 *
 * @type {StoryObj<typeof DataTable>}
 */
export const WithSelection = {
  args: {
    card: true,
    columns: [
      {
        label: html`<input
          type="checkbox"
          aria-label="Select every job on this page"
          indeterminate=${true}
        />`,
        class: 'select-cell',
      },
      ...COLUMNS,
    ],
  },
  render: args =>
    html`<${DataTable} ...${args}>
      ${JOBS.map(
        (job, index) =>
          html`<tr>
            <td class="select-cell">
              <input
                type="checkbox"
                checked=${index === 0}
                aria-label=${`Select ${job.title}`}
              />
            </td>
            <th scope="row">${job.title}</th>
            <td><${StateBadge} state=${job.state} /></td>
            <td class="num">${job.tokens.toLocaleString('en')}</td>
            <td><${Time} at=${Date.now() - (index + 1) * 7 * MINUTE} /></td>
          </tr>`
      )}
    <//>`,
};
