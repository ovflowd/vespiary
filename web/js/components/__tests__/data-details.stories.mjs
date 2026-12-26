import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { DataCell, DataTree } from '../data-details.mjs';
import { DataTable } from '../ui/data-table.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const LONG_TEXT =
  'Rebase the feature branch onto main, resolve the conflicts in the lockfile and rerun the whole test suite before pushing again. '.repeat(
    4
  );

const NESTED = {
  project: 'vespiary',
  kind: 'claude',
  priority: 2,
  token: '[redacted]',
  options: {
    model: 'opus',
    budget: { tokens: 200000, minutes: 45 },
    env: { CI: 'true', apiKey: '[redacted]' },
  },
  labels: ['ui', 'audit', { name: 'nested', color: '#336699' }],
  empty: {},
  none: [],
  closed: null,
};

/**
 * The data cell in a table row, as the audit log shows it.
 *
 * @param {any} args - The cell's props
 * @returns {any} A one-row table
 */
const InRow = args =>
  html`<${DataTable}
    card=${true}
    caption="Audit log"
    columns=${['Action', 'Target', 'Data']}
  >
    <tr>
      <td><code>${args.title}</code></td>
      <td class="small">j_01jq7kd2x9</td>
      <td class="small nowrap"><${DataCell} ...${args} /></td>
    </tr>
  <//>`;

/**
 * Opens the details and waits for the modal: axe would otherwise check a
 * closed, hidden dialog.
 *
 * @param {{ canvasElement: HTMLElement }} context - The story's root
 * @returns {Promise<HTMLButtonElement>} The button that opened it
 */
const openDetails = async ({ canvasElement }) => {
  const button = /** @type {HTMLButtonElement} */ (
    canvasElement.querySelector('.data-cell > button')
  );
  await userEvent.click(button);
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog')?.open).toBe(true)
  );

  return button;
};

/** @type {Meta<typeof DataCell>} */
export default {
  title: 'Data/DataCell',
  component: DataCell,
  subcomponents: { DataTree },
  args: {
    title: 'job.enqueue',
    name: 'Details of job.enqueue',
    facts: html`<p class="small">By passkey:laptop via web.</p>`,
  },
  render: args => html`<${InRow} ...${args} />`,
};

/**
 * A row without data shows a dash, and no button.
 *
 * @type {StoryObj<typeof DataCell>}
 */
export const NoData = {
  args: { data: {} },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('.data-cell')).toBeNull();
    await expect(canvasElement.querySelector('tbody')).toHaveTextContent('—');
  },
};

/** @type {StoryObj<typeof DataCell>} */
export const SmallData = {
  args: { data: { kind: 'merge', to: 'main' } },
};

/**
 * The summary keeps the row on one line: a long or nested field waits for
 * the modal.
 *
 * @type {StoryObj<typeof DataCell>}
 */
export const OneLine = {
  args: { data: { ...NESTED, title: LONG_TEXT } },
  play: async ({ canvasElement }) => {
    const cell = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.data-cell')
    );
    await expect(cell.getClientRects()).toHaveLength(1);
    await expect(cell).not.toHaveTextContent(/token|redacted/);
  },
};

/**
 * Nested objects indent under their key and arrays become lists; the values
 * the server redacted are left out and counted.
 *
 * @type {StoryObj<typeof DataCell>}
 */
export const LargeNested = {
  args: { data: NESTED },
  play: async context => {
    await openDetails(context);
    const dialog = /** @type {HTMLElement} */ (
      context.canvasElement.querySelector('dialog')
    );
    await expect(dialog.querySelector('.data-tree .data-tree')).not.toBeNull();
    await expect(dialog.querySelector('.data-list')).not.toBeNull();
    await expect(dialog).not.toHaveTextContent('[redacted]');
    await expect(dialog).toHaveTextContent('2 fields hidden');
  },
};

/** @type {StoryObj<typeof DataCell>} */
export const LongStrings = {
  args: {
    data: {
      summary: LONG_TEXT,
      path: `/var/lib/vespiary/${'nested/'.repeat(20)}file.txt`,
      markup: '<img src=x onerror=alert(1)>',
      [`a_long_snake_case_key_${'that_keeps_going_'.repeat(6)}end`]: 'x',
      'a key with spaces that is long enough to need a second line here': 1,
    },
  },
  play: async context => {
    await openDetails(context);
    const dialog = /** @type {HTMLElement} */ (
      context.canvasElement.querySelector('dialog')
    );
    await expect(dialog.querySelector('img')).toBeNull();
    await expect(dialog).toHaveTextContent('<img src=x onerror=alert(1)>');
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  },
};

/**
 * Escape closes the details, as the browser's own cancel of a modal does, and
 * focus goes back to the button that opened them; so does the close button.
 *
 * @type {StoryObj<typeof DataCell>}
 */
export const FocusReturns = {
  args: { data: { project: 'vespiary', cancelled: 3 } },
  play: async context => {
    const dialog = /** @type {HTMLDialogElement} */ (
      context.canvasElement.querySelector('dialog')
    );
    /**
     * Waits for the dialog's close event: one still queued would close the
     * next one at once.
     *
     * @returns {Promise<unknown>} Settles once the dialog has closed
     */
    const closed = () =>
      new Promise(resolve =>
        dialog.addEventListener('close', resolve, { once: true })
      );

    const button = await openDetails(context);
    let done = closed();
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await done;
    await expect(button).toHaveFocus();

    await openDetails(context);
    done = closed();
    /** @type {HTMLElement} */ (
      dialog.querySelector('button[aria-label="Close"]')
    ).click();
    await done;
    await expect(button).toHaveFocus();
  },
};

const readNested = fn(() => 'deep value');

/** @type {StoryObj<typeof DataCell>} */
export const LazyDetails = {
  render: args =>
    html`<${InRow}
      ...${args}
      data=${{
        kind: 'merge',
        nested: {
          get value() {
            return readNested();
          },
        },
      }}
    />`,
  play: async context => {
    await expect(readNested).not.toHaveBeenCalled();
    await openDetails(context);
    await expect(readNested).toHaveBeenCalled();
    await expect(
      context.canvasElement.querySelector('dialog')
    ).toHaveTextContent('deep value');
  },
};
