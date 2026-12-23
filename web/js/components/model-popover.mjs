import { useState, useLayoutEffect, useRef } from 'preact/hooks';

import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  modelEffort,
  prettyModelName,
  useListing,
} from '../lib/model-choices.mjs';
import { toastError } from '../lib/toast.mjs';
import { AgentIcon, shortModel } from './agent-label.mjs';
import { IconButton } from './buttons.mjs';
import { EffortScale, levelName } from './effort-scale.mjs';
import { Field } from './fields.mjs';
import { Icon } from './icons.mjs';
import { ModelMenu, useModelDropdown } from './model-menu.mjs';
import { ProviderChips } from './provider-chips.mjs';
import { LoadingStatus } from './skeleton.mjs';
import { usePlacement, Tooltip } from './tooltip.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue} from '../lib/model-choices.mjs' */
/** @typedef {{model:string|null,effort:string|null}} Selection */
/** @import {useProviderStatus,ProviderTarget} from '../lib/provider-hosts.mjs' */
/**
 * @typedef {object} PickerOptions
 * @property {string} [detail] - Job selection details
 * @property {string} [triggerClass] - Custom button classes
 * @property {Markup} [triggerContent] - Custom button contents
 * @property {()=>Promise<void>} [confirm] - Commit the current draft
 * @property {boolean} [account] - Offer providers accepting credentials
 * @property {boolean} [providerOnly] - Only provider is configurable
 * @property {string} value - Model ID or the empty default
 * @property {string|null} [effort] - Selected level
 * @property {string} [defaultEffort] - Level used when none is selected, if known
 * @property {boolean} [inherit] - Offer the swarm provider
 * @property {boolean} [summary] - Show the selection on the trigger
 * @property {Catalogue} [catalogue] - Supplied models instead of discovery
 * @property {string} [label] - Accessible trigger and panel name
 * @property {string} [error] - Form validation error
 * @property {string|null} [denied] - Why the picker cannot open
 * @property {boolean} [pending] - Target settings are loading
 * @property {ReturnType<typeof useProviderStatus>} [status] - Role checks shared with the form
 * @property {(id:string,needsModel?:boolean)=>void|Promise<void>} [onProvider] - Switch provider
 * @property {(id:string)=>void} [onInput] - Update the model draft
 * @property {(level:string)=>void} [onEffort] - Update the effort draft
 * @property {(next:Selection)=>void|Promise<void>} [apply] - Save both fields
 * @property {(open:boolean)=>void} [onOpen] - Notify the parent on toggle
 * @property {Markup} [children] - Scope controls and errors
 */
/** @typedef {ProviderTarget & PickerOptions} PickerProps */

/**
 * @param {boolean} busy - Pending save
 * @param {boolean} loading - Pending discovery
 * @returns {Markup} Status announcement
 */
const statusText = (busy, loading) =>
  busy
    ? html`<small role="status">Saving…</small>`
    : loading && html`<${LoadingStatus} label="Loading models" />`;

/**
 * @param {boolean} open - Is the panel active
 * @param {()=>void} dismiss - Clear transient state
 */
const usePanel = (open, dismiss) => {
  const anchor = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const panel = useRef(/** @type {HTMLDivElement|null} */ (null));
  const modelButton = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const { menu, showMenu, dropdown } = useModelDropdown(modelButton);
  /** Restore focus when the top layer closes. */
  const close = () => {
    if (
      document.activeElement === document.body ||
      panel.current?.contains(document.activeElement)
    ) {
      anchor.current?.focus();
    }
    showMenu(null);
    dismiss();
  };
  usePlacement(open, close, anchor, panel);
  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }
    (modelButton.current ?? panel.current?.querySelector('button'))?.focus();
    /** @param {Event} e - Document click */
    const outside = e => {
      const target = /** @type {Node} */ (e.target);
      if (
        !panel.current?.contains(target) &&
        !anchor.current?.contains(target)
      ) {
        close();
      } else if (
        !dropdown.current?.contains(target) &&
        !modelButton.current?.contains(target)
      ) {
        showMenu(null);
      }
    };
    /** @param {KeyboardEvent} e - Document key */
    const key = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (dropdown.current) {
          showMenu(null);
          modelButton.current?.focus({ preventScroll: true });
        } else {
          close();
        }
      }
    };
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('click', outside, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  return { anchor, panel, modelButton, dropdown, menu, showMenu, close };
};

/**
 * Update both fields together when a model changes its permitted levels.
 * @param {PickerProps} props - Destination
 * @param {string} model - Selected model ID
 * @param {string} next - Selected effort
 */
const saveSelection = async (
  { apply, value, onInput, onEffort },
  model,
  next
) => {
  if (apply) {
    await apply({ model: model || null, effort: next || null });
  } else {
    if (model !== value) {
      onInput?.(model);
    }
    onEffort?.(next);
  }
};

/**
 * Serialize immediate writes and discard previews when a change fails.
 * @param {PickerProps} props - Selected target
 * @param {()=>void} finish - Close the menu and restore keyboard focus
 */
const useSave = (props, finish) => {
  const [notice, explain] = useState('');
  const [busy, saving] = useState(false);
  const [preview, previewLevel] = useState(/** @type {string|null} */ (null));
  /** Clear temporary feedback when closing or starting a new selection. */
  const clear = () => {
    explain('');
    previewLevel(null);
  };
  /**
   * @param {()=>void|Promise<void>} action - Draft or API update
   * @param {string} [message] - Adjustment to announce after success
   */
  const run = async (action, message = '') => {
    if (busy || props.pending) {
      return;
    }
    finish();
    clear();
    saving(true);
    try {
      await action();
      explain(message);
    } catch (caught) {
      toastError(caught);
    } finally {
      saving(false);
    }
  };
  /**
   * @param {string} model - Selected id
   * @param {string} next - Selected effort
   */
  const change = (model, next) => {
    const adjusted =
      model && model !== props.value && props.effort && next !== props.effort;
    const message = adjusted
      ? `${levelName(props.effort || '')} effort is unavailable for this model. Using ${levelName(next)}.`
      : '';
    return run(() => saveSelection(props, model, next), message);
  };
  /** @param {string} id - New provider
   * @param {boolean} [needsModel] - Select a model before saving */
  const select = (id, needsModel) =>
    run(() => props.onProvider?.(id, needsModel));
  return { run, busy, notice, preview, previewLevel, clear, change, select };
};

/**
 * Bind the popover to an immediate save or a parent form draft.
 * @param {PickerProps} props - Selected target
 */
const usePicker = props => {
  const [open, toggle] = useState(false);
  const save = useSave(props, () => {
    if (bindings.menu !== null) {
      bindings.showMenu(null);
      bindings.modelButton.current?.focus();
    }
  });
  const [refresh, reload] = useState(0);

  const listing = useListing({
    ...props,
    open: open && !props.providerOnly,
    node: props.node ?? '',
    refresh,
    level: save.preview ?? props.effort ?? '',
  });
  const bindings = usePanel(open, () => {
    toggle(false);
    save.clear();
    props.onOpen?.(false);
  });
  return {
    ...save,
    ...bindings,
    id: usePrefixedId('model'),
    open,
    toggle,
    reload,
    refresh,
    listing,
  };
};

/**
 * @param {PickerProps} props - Trigger details
 * @param {ReturnType<typeof usePicker>} picker - Popover bindings
 * @returns {Markup} Trigger
 */
const trigger = (props, picker) => {
  const {
    provider,
    value,
    effort,
    label = 'Model and effort',
    error,
    denied,
    onOpen,
  } = props;
  const { anchor, open, id, close, toggle } = picker;
  const providerName = provider ? providerLabel(provider) : 'Swarm default';
  const name = props.providerOnly
    ? providerName
    : prettyModelName(provider, value);
  const title = [
    providerName,
    !props.providerOnly && (value ? shortModel(value) : null),
  ]
    .filter(Boolean)
    .join(' · ');
  const content =
    props.triggerContent ??
    html`${provider ? html`<${AgentIcon} decorative agent=${{ provider }} />` : html`<${Icon} name="nodes" />`}
      <span class="model-text">${name}</span>
      ${effort && html`<span class="effort-chip"> ${levelName(effort)}</span>`}
      <${Icon} name="expandModel" />`;
  /** @param {Record<string,any>} wiring - Field label and error bindings */
  const button = (wiring = {}) =>
    html`<${Tooltip}
      content=${!open && (props.detail || denied || title)}
      toggleOnClick=${false}
      ><button
        ...${wiring}
        type="button"
        ref=${anchor}
        class=${props.triggerClass ?? (props.detail ? 'small model-trigger agent-label' : 'small model-trigger')}
        aria-label=${props.triggerContent ? label : [label, name, effort && levelName(effort)].filter(Boolean).join(' ')}
        aria-disabled=${Boolean(denied)}
        aria-haspopup="dialog"
        aria-expanded=${open}
        aria-controls=${open ? id : undefined}
        onClick=${() => {
          if (open) {
            close();
          } else if (!denied) {
            toggle(true);
            onOpen?.(true);
          }
        }}
      >
        ${content}
      </button><//
    >`;
  return props.summary
    ? html`<${Field} label="Model" error=${error}>${button}<//>`
    : html`${button()}${error && html`<span class="error">${error}</span>`}`;
};

/**
 * @param {{props:PickerProps,picker:ReturnType<typeof usePicker>}} options - Active chooser
 * @returns {Markup} Model name and expandable search
 */
const ModelControl = ({ props, picker }) => {
  const { menu, showMenu, busy, change } = picker;
  const { name, list } = picker.listing;
  const disabled = busy || props.pending;
  /** @param {KeyboardEvent} event - Type directly from the focused name */
  const key = event => {
    if (disabled || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      showMenu('');
    } else if (event.key.length === 1 && event.key !== ' ') {
      event.preventDefault();
      showMenu(event.key);
    }
  };
  return html`<button
      type="button"
      ref=${picker.modelButton}
      class="small model-name"
      aria-haspopup="listbox"
      aria-controls=${menu !== null ? `${picker.id}-menu` : undefined}
      aria-disabled=${disabled}
      aria-expanded=${menu !== null}
      onKeyDown=${key}
      onClick=${() => !disabled && showMenu(menu === null ? '' : null)}
    >
      <span>${name}</span><${Icon} name="expandModel" />
    </button>
    ${
      menu !== null &&
      html`<div
        ref=${picker.dropdown}
        id=${`${picker.id}-menu`}
        class="model-dropdown"
        popover="manual"
        data-placement="below"
      >
        <${ModelMenu}
          key=${props.provider}
          initial=${menu}
          list=${list}
          value=${props.value}
          choose=${(/** @type {string} */ model) => change(model, modelEffort(list, model, props.effort || ''))}
          refresh=${() => picker.reload(picker.refresh + 1)}
        />
      </div>`
    }`;
};

/** @param {PickerProps} props - Field configuration
 * @returns {boolean} Whether effort changes have somewhere to go
 */
const isEditable = props => Boolean(props.onEffort || props.apply);

/**
 * @param {PickerProps} props - Field configuration
 * @param {ReturnType<typeof usePicker>} picker - Active chooser
 */
const modelControls = (props, picker) => {
  const { pending, onProvider, value } = props;
  const { busy, change } = picker;
  const { loading, levels, index, defaultLevel, chosen } = picker.listing;
  const showEffort = levels.length > 0 && isEditable(props);
  return html`
    ${
      onProvider &&
      html`<div inert=${busy || pending}>
        <${ProviderChips}
          provider=${props.provider}
          node=${props.node}
          labels=${props.labels}
          account=${props.account}
          inherit=${props.inherit}
          role=${props.role}
          lenient=${props.lenient}
          project=${props.project}
          status=${props.status}
          select=${picker.select}
        />
      </div>`
    }
    ${
      !props.providerOnly &&
      html`<div class="model-heading">
          <strong>Model</strong>
          <${IconButton}
            bordered
            label="Reset to provider default"
            disabled=${busy || pending}
            onClick=${() => change('', '')}
            icon="refresh"
          />
        </div>
        <${ModelControl} props=${props} picker=${picker} />
        ${picker.notice && html`<small role="status">${picker.notice}</small>`}
        ${!pending && showEffort && html`<${EffortScale} levels=${levels} index=${index} disabled=${picker.listing.disabled} defaultLevel=${defaultLevel} chosen=${chosen} explicit=${Boolean(props.effort)} busy=${busy} preview=${picker.previewLevel} commit=${(/** @type {string} */ next) => change(value, next)} />`} `
    }
    ${props.children && html`<div class="model-target" inert=${busy}>${props.children}</div>`}
    ${
      props.confirm &&
      html`<button
        type="button"
        class="small primary"
        disabled=${busy || pending}
        onClick=${() =>
          picker.run(async () => {
            await props.confirm?.();
            picker.close();
          })}
      >
        Apply
      </button>`
    }
    ${statusText(busy, Boolean(pending || loading))}
  `;
};

/**
 * Keep focus and the catalogue local to the active picker, even in a long queue.
 * @param {PickerProps} props - Form field or immediate persistence callback
 * @returns {Markup} Model and effort popover
 */
export const ModelPicker = props => {
  const picker = usePicker(props);
  const { label = 'Model and effort' } = props;
  const { id, open } = picker;
  const controls = open && modelControls(props, picker);
  return html`${trigger(props, picker)}
  ${
    open &&
    html`<div
      id=${id}
      ref=${picker.panel}
      popover="manual"
      role="dialog"
      aria-label=${label}
      class="model-panel"
      data-sheet="(max-width: 36rem)"
    >
      ${controls}
    </div>`
  }`;
};
