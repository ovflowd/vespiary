import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { useShortcuts, useNavigation } from '../lib/bulk-shortcuts.mjs';
import { plural } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { toastError } from '../lib/toast.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{label:string,icon:string,run:()=>unknown,reason?:string|null,count?:number|null,choice?:boolean}} BulkAction */
/** @typedef {{count:number,expected:string,note?:Markup}} Preview */
/** @typedef {{description:string,label?:string,title?:string,danger?:boolean,preview?:(all:boolean)=>Promise<Preview>,run:(all:boolean,expected?:string)=>Promise<void>,selectedReason?:string,allReason?:string}} Removal */
/** @typedef {{enter?:()=>void,page?:Markup,count:number,total:number,clear:()=>void,selectAll:()=>unknown,actions:BulkAction[],remove?:Removal,busy?:boolean,more?:boolean}} Props */

/**
 * @param {number} count - Number of records
 * @returns {string} The formatted value for display.
 */
const format = count => count.toLocaleString('en-US');

/** @param {boolean} all - Entire filtered set
 * @param {number} count - Affected records
 * @returns {string} The formatted record count.
 */
export const confirmationText = (all, count) =>
  all && count > 100 ? String(count) : '';

/** Capture the server snapshot while the user is reviewing the scope.
 * @param {Removal} remove - Permitted deletion
 * @param {boolean} all - Entire result
 * @param {number} count - Live size
 * @returns {{size:number,blocked?:string|boolean,note?:Markup,expected?:string}} Current scope and its review status.
 */
function usePreview(remove, all, count) {
  const [result, set] = useState(
    /** @type {{key:string,data?:Preview,error?:string}|null} */ (null)
  );
  const key = JSON.stringify([all, count]);
  const blocked = all ? remove.allReason : remove.selectedReason;
  useEffect(() => {
    let current = true;
    /** Read only the active segment, discarding late responses. */
    async function load() {
      if (!remove.preview || blocked) {
        return;
      }
      set(null);
      try {
        const data = await remove.preview(all);
        if (current) {
          set({ key, data });
        }
      } catch (error) {
        if (current) {
          set({ key, error: /** @type {Error} */ (error).message });
        }
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [key, blocked]);
  if (!remove.preview || blocked) {
    return { size: count, blocked };
  }
  const snapshot = result?.key === key ? result : null;
  if (!snapshot?.data) {
    return {
      size: count,
      blocked: true,
      note: snapshot?.error ?? 'Checking scope…',
    };
  }
  const { count: size, expected } = snapshot.data;
  const note =
    snapshot.data.note ??
    (size === count
      ? ''
      : `Only ${plural(size, 'job is', 'jobs are')} eligible. Jobs under review are kept.`);
  return { size, expected, blocked: false, note };
}

/** @param {Removal} remove - Scope restrictions
 * @param {Markup} [note] - Preview status
 * @returns {Markup} Markup for the scope notes.
 */
function scopeNotes(remove, note) {
  return html`${[remove.allReason, remove.selectedReason, note].filter(Boolean).map(text => html`<div>${text}</div>`)}`;
}

/**
 * @param {Pick<Props,'count'|'total'> & {remove:Removal,close:()=>void}} props - Live scope and bulk command
 * @returns {Markup} Confirmation for the selected or filtered records.
 */
export function BulkDialog({ count, total, remove, close }) {
  const { label = 'Delete' } = remove;
  const [all, setAll] = useState(false);
  const [typed, setTyped] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const target = all ? total : count;
  const { size, expected, blocked, note } = usePreview(remove, all, target);
  const required = confirmationText(all, size);
  const disabled = !size || blocked || (required && typed !== required);
  /** Executes the scope shown in the dialog. */
  async function submit() {
    if (disabled || saving) {
      return;
    }
    setSaving(true);
    try {
      await remove.run(all, expected);
      close();
    } catch (err) {
      setError(/** @type {Error} */ (err).message);
    } finally {
      setSaving(false);
    }
  }
  return html`<${Modal}
    open
    title=${remove.title ?? 'Delete records?'}
    busy=${saving}
    onSubmit=${submit}
    onClose=${close}
  >
    ${scopeButtons({ count, total, remove, all }, value => {
      setAll(value);
      setTyped('');
      setError('');
    })}
    ${scopeNotes(remove, note)}
    <p>${remove.description}</p>
    ${required && html`<label>Type ${required} to confirm<input inputmode="numeric" autocomplete="off" value=${typed} onInput=${(/** @type {any} */ e) => setTyped(e.currentTarget.value)} /></label>`}
    ${error && html`<p role="alert">${error}</p>`}
    <div class="row control-row">
      <button type="button" onClick=${close}>Cancel</button
      ><button
        type="submit"
        class=${remove.danger === false ? 'primary' : 'danger'}
        disabled=${Boolean(disabled)}
      >
        ${label} ${format(size)}
      </button>
    </div>
  <//>`;
}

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
    <div class="bulk-trigger" onKeyDown=${navigate}>
      ${primary && html`<button type="button" class="bulk-primary" disabled=${disabled || Boolean(primary.reason)} aria-description=${primary.reason || undefined} onClick=${() => invoke(primary)}>${primary.label} (${format(primary.count ?? count)})</button>`}
      <button
        type="button"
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

/** @param {{count:number,total:number,remove:Removal,all:boolean}} props - Available scopes
 * @param {(value:boolean)=>void} select - Switch scope
 * @returns {Markup} Scope controls */
function scopeButtons({ count, total, remove, all }, select) {
  return html`
    <div
      class="bulk-scope"
      role="group"
      aria-label=${`${remove.label ?? 'Delete'} scope`}
    >
      ${[false, true].map(
        value =>
          html`<button
            type="button"
            aria-pressed=${String(value === all)}
            disabled=${value ? Boolean(remove.allReason) : Boolean(remove.selectedReason)}
            onClick=${() => select(value)}
          >
            ${value ? `All ${format(total)} matching the current filters` : `${format(count)} selected`}
          </button>`
      )}
    </div>
  `;
}
