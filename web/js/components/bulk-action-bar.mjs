import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { useShortcuts, useNavigation } from '../lib/bulk-shortcuts.mjs';
import { classes, html } from '../lib/html.mjs';
import { toastError } from '../lib/toast.mjs';
import { BulkDialog } from './bulk-dialog.mjs';
import { IconButton } from './buttons/icon-button.mjs';
/** @import { Removal } from './bulk-dialog.mjs' */
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{label:string,icon:string,run:()=>unknown,reason?:string|null,count?:number|null,choice?:boolean}} BulkAction */
/** @typedef {{enter?:()=>void,page?:Markup,count:number,total:number,clear:()=>void,selectAll:()=>unknown,actions:BulkAction[],remove?:Removal,busy?:boolean,more?:boolean}} Props */

/**
 * @param {number} count - Number of records
 * @returns {string} The formatted value for display.
 */
const format = count => count.toLocaleString('en-US');

/** @param {BulkAction} action - Menu entry
 * @param {number} count - Selection size
 * @param {(action:BulkAction)=>Promise<void>} invoke - Activate item
 * @returns {Markup} Markup for the ghost, or no content when hidden.
 */
function menuItem(action, count, invoke) {
  return html`<button
    type="button"
    role="menuitem"
    class=${classes('ghost', action.choice && 'bulk-choice')}
    tabindex="-1"
    aria-description=${action.reason || undefined}
    aria-disabled=${String(Boolean(action.reason))}
    onClick=${() => invoke(action)}
  >
    <${Icon} name=${action.icon} />
    <span class="bulk-action-label">${action.label}</span>
    ${action.count === null ? null : html`<span class="bulk-action-count">${format(action.count ?? count)}</span>`}
  </button>`;
}
/**
 * @param {Props & {nav:ReturnType<typeof useNavigation>,disabled:boolean,lock:(value:boolean)=>void,confirm:(value:boolean)=>void}} props - Commands and menu controls
 * @returns {Markup} Markup for “Actions”, or no content when hidden.
 */
function Menu(props) {
  const { count, actions, remove, nav, disabled, lock } = props;
  const { trigger, last, navigate, open, show } = nav;
  /**
   * Opens the scope chooser.
   * @returns {void} No return value.
   */
  const choose = () => props.confirm(true);
  /** @param {BulkAction} action - Chosen operation */
  async function invoke(action) {
    if (action.reason || disabled) {
      return;
    }
    show(false);
    trigger.current?.focus();
    lock(true);
    try {
      await action.run();
    } catch (error) {
      toastError(error);
    } finally {
      lock(false);
    }
  }
  /**
   * @param {BulkAction} action - Visible command
   * @returns {Markup} Markup for the item.
   */
  const item = action => menuItem(action, count, invoke);
  const primary = actions.find(action => !action.reason) ?? actions[0];
  return html`
    <div
      class=${classes('bulk-trigger', primary && 'split-button')}
      onKeyDown=${navigate}
    >
      ${primary && html`<button type="button" class="split-button-action" disabled=${disabled || Boolean(primary.reason)} aria-description=${primary.reason || undefined} onClick=${() => invoke(primary)}>${primary.icon === 'git-merge' && html`<${Icon} name="git-merge" />`}${primary.label} (${format(primary.count ?? count)})</button>`}
      <button
        type="button"
        class=${primary ? 'split-button-toggle' : undefined}
        ref=${trigger}
        disabled=${disabled}
        aria-label="Actions"
        aria-haspopup="menu"
        aria-expanded=${String(open)}
        onClick=${() => {
          last.current = false;
          show(!open);
        }}
      >
        <span>Actions</span><${Icon} name="down" /><i
          ><${Icon} name="more"
        /></i>
      </button>
      ${
        open &&
        html`<div role="menu" aria-label="Selection actions" class="bulk-menu">
          ${(props.more || props.total > count) && html`<div class="bulk-mobile">${item({ label: 'Select all matching', icon: 'check', count: props.more ? null : props.total, run: props.selectAll })}</div>`}
          ${actions.map(item)}
          ${remove && html`<div class="bulk-delete">${item({ label: 'Delete…', icon: 'trash', run: choose, count: remove.selectedReason ? props.total : count })}</div>`}
        </div>`
      }
    </div>
  `;
}
/**
 * @param {Props} props - Selection and permitted operations
 * @returns {Markup} Markup for “Bulk actions”.
 */
function Bar(props) {
  const { count, total, remove, clear, selectAll, busy, more } = props;

  const [dialog, confirm] = useState(false);
  const [running, lock] = useState(false);
  const nav = useNavigation();
  const { root } = nav;
  const disabled = busy || running;
  useLayoutEffect(() => {
    root.current?.querySelector('button')?.focus({ preventScroll: true });
  }, []);
  const label = more
    ? 'Select all matching'
    : `Select all ${format(total)} matching`;
  useShortcuts(nav, props, Boolean(disabled || dialog), confirm);
  return html`<div
    class="bulk-bar control-row"
    data-empty=${!count ? 'yes' : undefined}
    data-size="small"
    ref=${root}
    role="group"
    aria-label="Bulk actions"
  >
    <span class="bulk-chip"
      ><span role="status">${format(count)} selected</span
      ><${IconButton}
        label="Clear selection"
        consumeEscape=${false}
        icon="close"
        disabled=${disabled}
        onClick=${clear}
    /></span>
    ${(more || total > count) && html`<button type="button" class="ghost small bulk-all" disabled=${disabled} onClick=${selectAll}>${label}</button>`}
    ${props.page}
    <${Menu}
      ...${props}
      ...${{ nav, disabled: disabled || !count, lock, confirm }}
    />
    ${dialog && remove && html`<${BulkDialog} ...${props} close=${() => confirm(false)} />`}
  </div>`;
}

/**
 * @param {Props} props - Only mount shortcuts while rows are selected.
 * @returns {Markup} Markup for the bar, or no content when hidden.
 */
export function BulkActionBar(props) {
  const button = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const idle = Boolean(props.enter);
  const previous = useRef(idle);
  useLayoutEffect(() => {
    if (idle && !previous.current && document.activeElement === document.body) {
      button.current?.focus({ preventScroll: true });
    }
    previous.current = idle;
  }, [idle]);
  return idle
    ? html`<div class="bulk-start">
        <button
          ref=${button}
          type="button"
          class="small ghost"
          onClick=${props.enter}
        >
          Select
        </button>
      </div>`
    : html`<${Bar} ...${props} />`;
}
