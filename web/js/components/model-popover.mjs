import { useState, useLayoutEffect, useRef } from 'preact/hooks';

import { defaultModel, emptyModel } from '../lib/default-model.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  modelChoice,
  prettyModelName,
  useListing,
} from '../lib/model-choices.mjs';
import { useProviderModels } from '../lib/provider-models.mjs';
import { toastError } from '../lib/toast.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { AgentIcon, shortModel } from './agent-label.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { levelName } from './effort-scale.mjs';
import { Field } from './fields/field.mjs';
import { Icon } from './icons.mjs';
import { defaultControl, effortControl } from './model-defaults.mjs';
import { ModelControl, useModelDropdown } from './model-menu.mjs';
import { ProviderChips } from './provider-chips.mjs';
import { LoadingStatus } from './skeleton.mjs';
import { usePlacement, Tooltip } from './tooltip.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue,Choice} from '../lib/model-choices.mjs' */
/** @import {DefaultsOf} from '../lib/default-model.mjs' */
/** @typedef {{model:string|null,effort:string|null}} Selection */
/** @import {useProviderStatus,ProviderTarget} from '../lib/provider-hosts.mjs' */
/**
 * @typedef {object} PickerOptions
 * @property {Markup} [detail] - Job selection details
 * @property {string} [triggerClass] - Custom button classes
 * @property {Markup} [triggerContent] - Custom button contents
 * @property {()=>Promise<void>} [confirm] - Commit the current draft
 * @property {boolean} [account] - Offer providers accepting credentials
 * @property {()=>void} [onProviderDefaultSaved] - Reset the draft after saving a provider default
 * @property {boolean} [providerOnly] - Only provider is configurable
 * @property {string} value - Model ID or the empty default
 * @property {string|null} [effort] - Selected level
 * @property {DefaultsOf} [defaults] - What the settings give when nothing is selected
 * @property {string|null} [accountId] - Account the target runs on
 * @property {boolean} [inherit] - Offer the swarm provider
 * @property {string} [inherited] - The provider that is, if known
 * @property {boolean} [summary] - Show the selection on the trigger
 * @property {()=>void} [refreshCatalogue] - Refresh supplied models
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
 * @returns {{ anchor: RefObject<HTMLButtonElement | null>; panel: RefObject<HTMLDivElement | null>; modelButton: RefObject<HTMLButtonElement | null>; dropdown: RefObject<HTMLDivElement | null>; menu: string | null; showMenu: Dispatch<StateUpdater<string | null>>; close: () => void }} The anchor, panel, model button and dropdown.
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
 * @returns {{ run: (action: () => void | Promise<void>, message?: string) => Promise<void>; busy: boolean; notice: string; preview: string | null; previewLevel: Dispatch<StateUpdater<string | null>>; clear: () => void; change: (model: string, next: string) => Promise<void>; select: (id: string, needsModel?: boolean) => Promise<void> }} The run, busy, notice and preview.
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
   * @returns {Promise<void>} Resolves when the requested effort change has been saved.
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
   * @param {boolean} [needsModel] - Select a model before saving
   * @returns {Promise<void>} Resolves when validation or saving completes.
   */
  const select = (id, needsModel) =>
    run(() => props.onProvider?.(id, needsModel));
  return { run, busy, notice, preview, previewLevel, clear, change, select };
};

/**
 * Bind the popover to an immediate save or a parent form draft.
 * @param {PickerProps} props - Selected target
 * @returns {{ id: string; open: boolean; toggle: Dispatch<StateUpdater<boolean>>; reload: Dispatch<StateUpdater<number>>; refresh: number; listing: { levels: string[]; disabled: Record<string, string>; defaultLevel: string; chosen: boolean; index: number } & { named: string } & { list?: Catalogue; loading: boolean; given: ReturnType<DefaultsOf>; stands: string }; selected:Choice; unset: { label: string; short: string; hint: string; context?:string|number|null }; anchor: RefObject<HTMLButtonElement | null>; panel: RefObject<HTMLDivElement | null>; modelButton: RefObject<HTMLButtonElement | null>; dropdown: RefObject<HTMLDivElement | null>; menu: string | null; showMenu: Dispatch<StateUpdater<string | null>>; close: () => void; run: (action: () => void | Promise<void>, message?: string) => Promise<void>; busy: boolean; notice: string; preview: string | null; previewLevel: Dispatch<StateUpdater<string | null>>; clear: () => void; change: (model: string, next: string) => Promise<void>; select: (id: string, needsModel?: boolean) => Promise<void> }} The save, bindings, open and toggle.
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

  const { provider, inherited, accountId } = props;
  const runs = provider || inherited || '';
  const known =
    useProviderModels(
      props.catalogue ||
        props.providerOnly ||
        (props.value && runs !== 'claude')
        ? ''
        : runs,
      accountId
    ) ?? null;
  const listing = useListing({
    ...props,
    known,
    open: open && !props.providerOnly,
    node: props.node ?? '',
    refresh,
    level: save.preview ?? props.effort ?? '',
    stands:
      /**
       * Which model an empty choice comes to, as its label names it.
       * @param {Catalogue|null|undefined} catalogue - Models and last runs
       * @param {ReturnType<DefaultsOf>} defaults - What the settings give
       * @returns {string} Which model an empty choice comes to, as its label names it.
       */
      (catalogue, defaults) => emptyModel(catalogue, { defaults, accountId }),
  });
  const info = listing.list ?? known;
  const empty = emptyModel(info, { defaults: listing.given, accountId });
  const unset = {
    ...defaultModel(runs, info, {
      defaults: listing.given,
      accountId,
      inherited: !provider,
    }),
    context: modelChoice(info, empty).context,
  };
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
    reload: props.refreshCatalogue ?? reload,
    refresh,
    listing,
    selected: modelChoice(info, props.value),
    unset,
  };
};

/** @typedef {ReturnType<typeof usePicker>} Picker */

/**
 * @param {PickerProps} props - Trigger details
 * @param {Picker} picker - Popover bindings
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
  const { anchor, open, id, close, toggle, unset } = picker;
  const providerName = provider ? providerLabel(provider) : 'Swarm default';
  const selected = value
    ? (picker.selected.resolvedModel && picker.selected.label) ||
      prettyModelName(provider, value)
    : unset.label;
  const name = props.providerOnly ? providerName : selected;
  let title = providerName;
  if (!props.providerOnly) {
    title = value
      ? `${title} · ${shortModel(value, picker.selected.label)}`
      : unset.hint || title;
  }
  const content =
    props.triggerContent ??
    html`${provider ? html`<${AgentIcon} decorative agent=${{ provider }} />` : html`<${Icon} name="nodes" />`}
      <span class="model-text">${name}</span>
      ${effort && html`<span class="effort-chip"> ${levelName(effort)}</span>`}
      <${Icon} name="expandModel" />`;
  /**
   * @param {Record<string,any>} wiring - Field label and error bindings
   * @returns {Markup} Markup for the tooltip.
   */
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
 * @param {PickerProps} props - Field configuration
 * @param {Picker} picker - Active chooser
 * @returns {Markup} Markup for “Reset to default”.
 */
const modelControls = (props, picker) => {
  const { pending, onProvider } = props;
  const { busy, change } = picker;
  const { loading } = picker.listing;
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
            label="Reset to default"
            disabled=${busy || pending}
            onClick=${() => change('', '')}
            icon="refresh"
          />
        </div>
        <${ModelControl} props=${props} picker=${picker} />
        ${picker.notice && html`<small role="status">${picker.notice}</small>`}
        ${!pending && effortControl(props, picker)}
        ${!pending && defaultControl(props, picker)} `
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
