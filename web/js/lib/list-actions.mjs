import { BulkActionBar } from '../components/bulk-action-bar.mjs';
import { bulkQuantity } from '../components/bulk-confirmation.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { useChecks, runBatch } from './bulk.mjs';
import { html } from './html.mjs';
import { isAdmin } from './rights.mjs';
import { toast } from './toast.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {BulkAction} from '../components/bulk-action-bar.mjs' */
/** @typedef {{label:string,icon:string,eligible?:(row:any)=>boolean,confirm?:string,confirmVerb?:string,noun?:string,apply:(row:any)=>Promise<unknown>}} Command */

/** @param {Command} command - One operation
 * @param {ReturnType<typeof useChecks<any>>} bulk - What is selected
 * @param {()=>unknown} [reload] - Refresh once after the batch
 * @returns {BulkAction} Its button */
function bulkAction(command, bulk, reload) {
  const targets = command.eligible
    ? bulk.selected.filter(command.eligible)
    : bulk.selected;
  const count = targets.length;
  return {
    label: command.label,
    icon: command.icon,
    count,
    reason: count ? null : 'Select eligible items.',
    /** Confirm the snapshot once and preserve each individual request. */
    async run() {
      if (command.confirm) {
        const verb = command.confirmVerb ?? command.label;
        const noun = command.noun ?? 'item';
        const ok = await confirmAction({
          title: `${verb} ${bulkQuantity(count, `selected ${noun}`)}?`,
          bulk: {
            description: command.confirm,
            items: targets.map(row => ({ title: row.name ?? row.label })),
          },
          confirmLabel: `${verb} ${bulkQuantity(count, noun)}`,
        });
        if (!ok) {
          return;
        }
      }
      try {
        await runBatch(targets, command.apply);
        toast(`${command.label} completed for ${count} selected.`, 'ok');
      } finally {
        bulk.clear();
        await reload?.();
      }
    },
  };
}

/** @param {any[]} rows - Local list in display order
 * @param {Command[]} commands - Operations that also exist on each row
 * @param {()=>unknown} [reload] - Refresh once after the batch
 * @param {{page?:any[],allowed?:(row:any)=>boolean}} [options] - The visible
 * page of a locally paged list, and which rows the viewer may act on: an
 * owner's unless given
 * @returns {{active:boolean,bar:Markup,check:(row:any)=>Markup}} Controls for eligible rows */
export function useListActions(
  rows,
  commands,
  reload,
  { page, allowed = isAdmin } = {}
) {
  /** @param {any} row - Current record
   * @returns {boolean} Whether a row has an available command */
  const eligible = row =>
    allowed(row) &&
    commands.some(command => !command.eligible || command.eligible(row));
  const items = rows.filter(eligible);
  const bulk = useChecks(
    items,
    row => row.id,
    row => row.name ?? row.label,
    page?.filter(eligible)
  );
  const actions = commands.map(command => bulkAction(command, bulk, reload));
  return {
    active: bulk.active && items.length > 0,
    bar:
      items.length > 0 &&
      html`<${BulkActionBar}
        enter=${bulk.active ? undefined : bulk.enter}
        clear=${bulk.clear}
        count=${bulk.selected.length}
        total=${items.length}
        page=${bulk.pageCheck}
        selectAll=${bulk.selectAll}
        actions=${actions}
      />`,
    /** @param {any} row - Visible record
     * @returns {Markup} Checkbox for an actionable row */
    check: row => eligible(row) && bulk.check(row),
  };
}

/** @param {(id:string)=>Promise<any>} test - The row's connection check
 * @returns {Command} Report negative responses as well as request failures */
export function testCommand(test) {
  return {
    label: 'Test',
    icon: 'check',
    /** @param {any} row - Account or integration */
    async apply(row) {
      const result = await test(row.id);
      if (
        result.ok === false ||
        result.status === 'fail' ||
        result.status === 'warn'
      ) {
        throw new Error(
          `${row.name ?? row.label} — ${result.detail ?? result.error ?? 'Test failed.'}`
        );
      }
    },
  };
}
