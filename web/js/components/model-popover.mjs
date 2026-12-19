import { useState, useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { useListing } from '../lib/model-choices.mjs';
import { toastError } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';
import { usePlacement } from './tooltip.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue} from '../lib/model-choices.mjs' */
/** @typedef {{model:string|null,effort:string|null}} Selection */
/** @typedef {{provider:string,value:string,effort?:string|null,node?:string,catalogue?:Catalogue,label?:string,error?:string,denied?:string|null,onInput?:(id:string)=>void,onEffort?:(level:string)=>void,apply?:(next:Selection)=>void|Promise<void>,children?:Markup,onOpen?:(open:boolean)=>void,pending?:boolean}} PickerProps */

/**
 * @param {string} level - Catalogue value
 * @returns {string} Accessible effort name
 */
const levelName = level =>
  level ? level[0].toUpperCase() + level.slice(1) : 'Default';

/**
 * @param {{list?:Catalogue,value:string,choose:(id:string)=>void,id:string}} props - Filtered choices
 * @returns {Markup} Catalogue entries
 */
const Options = ({ list, value, choose, id }) => {
  const models = new Map(list?.models.map(model => [model.name, model]));
  const preferred = list?.preferredModels ?? [];
  const ids = new Set(['', ...preferred, ...models.keys(), value]);
  return [...ids].map(name => {
    const model = models.get(name);
    const title = model?.label || name || 'Provider default';
    if (
      name &&
      ![name, title].join(' ').toLowerCase().includes(id.toLowerCase())
    ) {
      return null;
    }
    return html`<button
      type="button"
      key=${name}
      disabled=${Boolean(model?.disabledReason)}
      aria-pressed=${name === value}
      onClick=${() => choose(name)}
    >
      <span
        >${preferred.includes(name) ? '★ ' : ''}${title}
        ${model?.context ? `${Math.round(model.context / 1000)}k` : ''}
        ${model?.disabledReason}</span
      >
      ${name === value && html`<${Icon} name="check" />`}
    </button>`;
  });
};

/**
 * @param {{list?:Catalogue,value:string,choose:(id:string)=>void,refresh:()=>void}} props - Model choices
 * @returns {Markup} Searchable list and explicit custom id entry
 */
const ModelMenu = ({ list, value, choose, refresh }) => {
  const [query, search] = useState('');
  const [custom, edit] = useState(false);
  const input = useRef(/** @type {HTMLInputElement|null} */ (null));
  useLayoutEffect(() => input.current?.focus(), [custom]);
  const models = list?.models ?? [];
  const id = query.trim();
  const valid =
    id &&
    id.length <= 200 &&
    !/\p{Cc}/u.test(query) &&
    !models.find(m => m.name === id)?.disabledReason;
  return html`<div class="model-menu">
    <input
      ref=${input}
      aria-label=${custom ? 'Custom model ID' : 'Search models'}
      placeholder=${custom ? 'Enter model ID' : 'Search models'}
      value=${query}
      onInput=${(/** @type {any} */ e) => search(e.currentTarget.value)}
      onKeyDown=${(/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (custom && valid) {
            choose(id);
          }
        }
      }}
    />
    ${
      custom
        ? html`<button
            type="button"
            disabled=${!valid}
            onClick=${() => choose(id)}
          >
            Use model ID
          </button>`
        : html`<${Options}
              list=${list}
              value=${value}
              choose=${choose}
              id=${id}
            />
            <button
              type="button"
              onClick=${() => {
                search('');
                edit(true);
              }}
            >
              Other model id…
            </button>
            <button type="button" onClick=${refresh}>Refresh models</button>`
    }
  </div>`;
};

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
  busy || loading
    ? html`<small role="status">${busy ? 'Saving…' : 'Loading…'}</small>`
    : null;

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
    dismiss();
    anchor.current?.focus();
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
 * Bind the popover to an immediate save or a parent form draft.
 * @param {PickerProps} props - Selected target
 */
const usePicker = props => {
  const { value, onInput, onEffort, apply, onOpen, pending } = props;
  const [open, toggle] = useState(false);
  const [menu, showMenu] = useState(false);
  const [busy, saving] = useState(false);
  const [preview, previewLevel] = useState(/** @type {string|null} */ (null));
  const [refresh, reload] = useState(0);

  const listing = useListing({
    open,
    ...props,
    node: props.node ?? '',
    refresh,
    level: preview ?? props.effort ?? '',
  });
  const bindings = usePanel(open, () => {
    toggle(false);
    showMenu(false);
    previewLevel(null);
    onOpen?.(false);
  });
  /**
   * @param {string} model - Selected id
   * @param {string} next - Selected effort
   */
  const change = async (model, next) => {
    if (busy || pending) {
      return;
    }
    if (menu) {
      showMenu(false);
      bindings.modelButton.current?.focus();
    }
    saving(true);
    try {
      if (apply) {
        await apply({ model: model || null, effort: next || null });
      } else if (model !== value) {
        onInput?.(model);
      } else {
        onEffort?.(next);
      }
    } catch (caught) {
      toastError(caught);
    } finally {
      saving(false);
      previewLevel(null);
    }
  };
  return {
    ...bindings,
    id: usePrefixedId('model'),
    open,
    toggle,
    menu,
    showMenu,
    busy,
    previewLevel,
    reload,
    refresh,
    listing,
    change,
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
  return html`<button
      type="button"
      ref=${anchor}
      class="small model-trigger"
      aria-label=${label}
      title=${denied || [label, provider, value || 'Provider default', levelName(effort || '')].filter(Boolean).join(' · ')}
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
    </button>
    ${error && html`<span class="error">${error}</span>`} `;
};

/**
 * Keep focus and the catalogue local to the active picker, even in a long queue.
 * @param {PickerProps} props - Form field or immediate persistence callback
 * @returns {Markup} Model and effort popover
 */
export const ModelPicker = props => {
  const picker = usePicker(props);
  const { label = 'Model and effort', pending, effort, value } = props;
  const { id, open, menu, showMenu, busy, change } = picker;
  const { list, loading, levels, index, name } = picker.listing;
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
      <button
        type="button"
        ref=${picker.modelButton}
        class="model-name"
        aria-disabled=${busy || pending}
        aria-expanded=${menu}
        onClick=${() => !busy && !pending && showMenu(!menu)}
      >
        <span>${name}</span><${Icon} name="expandModel" />
      </button>
      ${menu && html`<${ModelMenu} list=${list} value=${value} choose=${(/** @type {string} */ model) => change(model, model === value ? effort || '' : '')} refresh=${() => picker.reload(picker.refresh + 1)} />`}
      ${!pending && levels.length > 1 && (props.onEffort || props.apply) && html`<${EffortScale} levels=${levels} index=${index} preview=${picker.previewLevel} commit=${(/** @type {string} */ next) => change(value, next)} />`}
      ${props.children && html`<div class="model-target" inert=${busy}>${props.children}</div>`}
      ${statusText(busy, Boolean(pending || loading))}
    </div>`
  }`;
};
