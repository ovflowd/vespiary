import {
  useImperativeHandle,
  useState,
  useLayoutEffect,
  useRef,
} from 'preact/hooks';

import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { modelEffort, useListing } from '../lib/model-choices.mjs';
import { toastError } from '../lib/toast.mjs';
import { Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { ModelMenu } from './model-menu.mjs';
import { ProviderChips } from './provider-chips.mjs';
import { LoadingStatus } from './skeleton.mjs';
import { usePlacement, Tooltip } from './tooltip.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue} from '../lib/model-choices.mjs' */
/** @typedef {{model:string|null,effort:string|null}} Selection */
/** @import {ProviderTarget} from '../lib/provider-hosts.mjs' */
/**
 * @typedef {object} PickerOptions
 * @property {import('preact').RefObject<(() => void) | null>} [showRef] - Open from a queue action that can scroll away
 * @property {string} value - Model ID or the empty default
 * @property {string|null} [effort] - Selected level
 * @property {boolean} [inherit] - Offer the swarm provider
 * @property {boolean} [summary] - Show the selection on the trigger
 * @property {Catalogue} [catalogue] - Supplied models instead of discovery
 * @property {string} [label] - Accessible trigger and panel name
 * @property {string} [error] - Form validation error
 * @property {string|null} [denied] - Why the picker cannot open
 * @property {boolean} [pending] - Target settings are loading
 * @property {(id:string)=>void|Promise<void>} [onProvider] - Switch provider
 * @property {(id:string)=>void} [onInput] - Update the model draft
 * @property {(level:string)=>void} [onEffort] - Update the effort draft
 * @property {(next:Selection)=>void|Promise<void>} [apply] - Save both fields
 * @property {(open:boolean)=>void} [onOpen] - Notify the parent on toggle
 * @property {Markup} [children] - Scope controls and errors
 */
/** @typedef {ProviderTarget & PickerOptions} PickerProps */

/**
 * @param {string} level - Catalogue value
 * @returns {string} Accessible effort name
 */
const levelName = level =>
  level ? level[0].toUpperCase() + level.slice(1) : 'Default';

/**
 * @param {{levels:string[],index:number,preview:(level:string)=>void,commit:(level:string)=>void}} props - Discrete positions
 * @returns {Markup} Native range with visible ticks
 */
const EffortScale = ({ levels, index, preview, commit }) => {
  const end = levels.length - 1;
  /** @param {KeyboardEvent} event - Slider key */
  const move = event => {
    const positions = /** @type {Record<string,number>} */ ({
      Home: 0,
      End: end,
      ArrowRight: index + 1,
      ArrowUp: index + 1,
      ArrowLeft: index - 1,
      ArrowDown: index - 1,
    });
    const next = positions[event.key];
    if (typeof next === 'number') {
      event.preventDefault();
      if (next !== index && levels[next] !== undefined) {
        commit(levels[next]);
      }
    }
  };
  return html`<div class="model-scale">
    ${levels.map((item, i) => html`<span aria-hidden="true" class=${i === index ? 'current' : ''} data-filled=${i < index}></span>`)}
    <input
      type="range"
      min="0"
      max=${end}
      value=${index}
      aria-label="Effort"
      aria-valuetext=${levelName(levels[index])}
      onKeyDown=${move}
      onInput=${(/** @type {any} */ e) => preview(levels[e.currentTarget.value])}
      onChange=${(/** @type {any} */ e) => commit(levels[e.currentTarget.value])}
    />
  </div>`;
};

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
 * @returns {{anchor:import('preact').RefObject<HTMLButtonElement|null>,panel:import('preact').RefObject<HTMLDivElement|null>,modelButton:import('preact').RefObject<HTMLButtonElement|null>,close:()=>void}} Popover bindings
 */
const usePanel = (open, dismiss) => {
  const anchor = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const panel = useRef(/** @type {HTMLDivElement|null} */ (null));
  const modelButton = useRef(/** @type {HTMLButtonElement|null} */ (null));
  /** Restore focus when the top layer closes. */
  const close = () => {
    if (
      document.activeElement === document.body ||
      panel.current?.contains(document.activeElement)
    ) {
      anchor.current?.focus();
    }
    dismiss();
  };
  usePlacement(open, close, anchor, panel);
  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }
    modelButton.current?.focus();
    /** @param {Event} e - Document click */
    const outside = e => {
      const target = /** @type {Node} */ (e.target);
      if (
        !panel.current?.contains(target) &&
        !anchor.current?.contains(target)
      ) {
        close();
      }
    };
    /** @param {KeyboardEvent} e - Document key */
    const key = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('click', outside, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  return { anchor, panel, modelButton, close };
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
  /** @param {string} id - New provider */
  const select = id => run(() => props.onProvider?.(id));
  return { busy, notice, preview, previewLevel, clear, change, select };
};

/**
 * Bind the popover to an immediate save or a parent form draft.
 * @param {PickerProps} props - Selected target
 */
const usePicker = props => {
  const [open, toggle] = useState(false);
  const [menu, showMenu] = useState(/** @type {string|null} */ (null));
  const save = useSave(props, () => {
    if (menu !== null) {
      showMenu(null);
      bindings.modelButton.current?.focus();
    }
  });
  const [refresh, reload] = useState(0);

  const listing = useListing({
    open,
    ...props,
    node: props.node ?? '',
    refresh,
    level: save.preview ?? props.effort ?? '',
  });
  useImperativeHandle(props.showRef, () => () => {
    props.onOpen?.(true);
    toggle(true);
  });
  const bindings = usePanel(open && !props.showRef, () => {
    toggle(false);
    showMenu(null);
    save.clear();
    props.onOpen?.(false);
  });
  return {
    ...save,
    ...bindings,
    id: usePrefixedId('model'),
    open,
    toggle,
    menu,
    showMenu,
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
  const summary = [
    provider ? providerLabel(provider) : 'Swarm default',
    value || 'Provider default',
    effort && levelName(effort),
  ]
    .filter(Boolean)
    .join(' · ');
  return html`<${Tooltip}
      content=${!open && (denied || summary)}
      toggleOnClick=${false}
      ><button
        type="button"
        ref=${anchor}
        class="small model-trigger"
        aria-label=${props.summary ? `${label} · ${summary}` : label}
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
        <${Icon} name="bolt" />
        ${props.summary && html`<span>${summary}</span>`}
      </button><//
    >
    ${error && html`<span class="error">${error}</span>`} `;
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
      class="model-name"
      aria-disabled=${disabled}
      aria-expanded=${menu !== null}
      onKeyDown=${key}
      onClick=${() => !disabled && showMenu(menu === null ? '' : null)}
    >
      <span>${name}</span><${Icon} name="expandModel" />
    </button>
    ${
      menu !== null &&
      html`<${ModelMenu}
        key=${props.provider}
        initial=${menu}
        list=${list}
        value=${props.value}
        choose=${(/** @type {string} */ model) => change(model, modelEffort(list, model, props.effort || ''))}
        refresh=${() => picker.reload(picker.refresh + 1)}
      />`
    }`;
};

/**
 * @param {PickerProps} props - Field configuration
 * @param {ReturnType<typeof usePicker>} picker - Active chooser
 */
const modelControls = (props, picker) => {
  const { pending, onProvider, value } = props;
  const { busy, change } = picker;
  const { loading, levels, index } = picker.listing;
  return html`
    ${
      onProvider &&
      html`<div inert=${busy || pending}>
        <${ProviderChips}
          provider=${props.provider}
          node=${props.node}
          labels=${props.labels}
          inherit=${props.inherit}
          role=${props.role}
          select=${picker.select}
        />
      </div>`
    }
    <div class="model-heading">
      <${Icon} name="bolt" /><strong
        >${levels.length > 1 ? levelName(levels[index]) : 'Model'}</strong
      >
      <button
        type="button"
        class="small"
        aria-label="Reset to provider default"
        disabled=${busy || pending}
        onClick=${() => change('', '')}
      >
        <${Icon} name="refresh" />
      </button>
    </div>
    <${ModelControl} props=${props} picker=${picker} />
    ${picker.notice && html`<small role="status">${picker.notice}</small>`}
    ${!pending && levels.length > 1 && (props.onEffort || props.apply) && html`<${EffortScale} levels=${levels} index=${index} preview=${picker.previewLevel} commit=${(/** @type {string} */ next) => change(value, next)} />`}
    ${props.children && html`<div class="model-target" inert=${busy}>${props.children}</div>`}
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
  // The phone actions menu closes when its row scrolls away. Keep the editor
  // mounted alongside it so an unfinished custom model ID survives.
  if (props.showRef) {
    return html`<${Modal} open=${open} title=${label} onClose=${picker.close}>
      <div class="model-target">${controls}</div>
    <//>`;
  }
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
    >
      ${controls}
    </div>`
  }`;
};
