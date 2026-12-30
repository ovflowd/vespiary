import { BulkActionBar } from '../components/bulk-action-bar.mjs';
import { bulkQuantity } from '../components/bulk-confirmation.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { useChecks, runBatch } from './bulk.mjs';
import { html } from './html.mjs';
import { isAdmin } from './rights.mjs';
import { toast } from './toast.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @typedef {{label:string,icon:string,eligible?:(row:any)=>boolean,confirm?:string,confirmVerb?:string,noun?:string,apply:(row:any)=>Promise<unknown>}} Command */

/** @param {any[]} rows - Local list in display order
 * @param {Command[]} commands - Owner operations that also exist on each row
 * @param {()=>unknown} [reload] - Refresh once after the batch
 * @param {any[]} [page] - Visible page of a locally paged list
 * @returns {{active:boolean,bar:Markup,check:(row:any)=>Markup}} Controls for eligible rows */
export function useListActions(rows, commands, reload, page) {
  /** @param {any} row - Current record
   * @returns {boolean} Whether a row has an available command */
  const eligible = row =>
    commands.some(command => !command.eligible || command.eligible(row));
  const items = isAdmin() ? rows.filter(eligible) : [];
  const bulk = useChecks(
    items,
    row => row.id,
    row => row.name ?? row.label,
    page?.filter(eligible)
  );
  const actions = commands.map(command => {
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
          const ok = await confirmAction({
            title: `${command.label} ${count} selected?`,
            bulk: {
              description: command.confirm,
              items: targets.map(row => ({ title: row.name ?? row.label })),
            },
            confirmLabel: `${command.confirmVerb ?? command.label} ${bulkQuantity(count, command.noun ?? 'item')}`,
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
  });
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
    check: row => isAdmin() && eligible(row) && bulk.check(row),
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
