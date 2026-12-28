import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import {
  modelChoice,
  modelEffort,
  modelGroups,
} from '../lib/model-choices.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Icon } from './icons.mjs';
import { wrapIndex } from './selection-index.mjs';
import { usePlacement } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';

/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */
/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue, Choice} from '../lib/model-choices.mjs' */
/** @import {Picker, PickerProps} from './model-popover.mjs' */
/** @typedef {{list?:Catalogue,value:string,unset:{label:string,hint:string,context?:number|string|null},choose:(id:string)=>void,refresh:()=>void,initial:string}} MenuProps */

/**
 * Focus search once the nested popover has entered the top layer.
 * @param {RefObject<HTMLButtonElement|null>} modelButton - Menu anchor
 * @returns {{ menu: string | null; showMenu: Dispatch<StateUpdater<string | null>>; dropdown: RefObject<HTMLDivElement | null> }} The menu, show menu and dropdown.
 */
export const useModelDropdown = modelButton => {
  const [menu, showMenu] = useState(/** @type {string|null} */ (null));
  const dropdown = useRef(/** @type {HTMLDivElement|null} */ (null));
  const expanded = menu !== null;
  usePlacement(expanded, () => showMenu(null), modelButton, dropdown);
  useLayoutEffect(() => {
    if (expanded) {
      dropdown.current?.querySelector('input')?.focus({ preventScroll: true });
    }
  }, [expanded]);
  return { menu, showMenu, dropdown };
};

/**
 * @param {number|string} tokens - Context window
 * @returns {string} Compact token count
 */
const contextSize = tokens => {
  if (typeof tokens === 'string') {
    return tokens;
  }
  return tokens >= 1000000 ? `${tokens / 1000000}M` : `${tokens / 1000}k`;
};

/**
 * @param {{model:Choice,id:string,selected:boolean,active:boolean,preferred:boolean,choose:(id:string)=>void}} props - Model and keyboard state
 * @returns {Markup} Listbox option
 */
const Option = ({ model, id, selected, active, preferred, choose }) =>
  html`<${TruncatedText}
    composite
    text=${model.description ?? ''}
    detail=${model.context ? undefined : 'Context window unknown'}
    ><button
      type="button"
      class="model-option"
      id=${id}
      role="option"
      tabIndex="-1"
      disabled=${Boolean(model.disabledReason)}
      aria-disabled=${Boolean(model.disabledReason)}
      aria-selected=${selected}
      data-active=${active}
      onClick=${() => choose(model.name)}
    >
      <span>
        ${preferred && '★ '}${model.label || model.name}
        <small class="model-context" aria-hidden=${!model.context}
          >${model.context ? contextSize(model.context) : '?'}</small
        >
        ${model.description && html`<small class="model-description truncate">${model.description}</small>`}
        ${model.disabledReason && html`<small>${model.disabledReason}</small>`}
      </span>
      ${selected && html`<${Icon} name="check" />`}
    </button><//
  >`;

/**
 * @param {{list?:Catalogue,choose:(id:string)=>void}} props - Custom ID handler
 * @returns {Markup} Manual entry for models outside the catalogue
 */
const CustomModel = ({ list, choose }) => {
  const [query, search] = useState('');
  const input = useRef(/** @type {HTMLInputElement|null} */ (null));
  useLayoutEffect(() => input.current?.focus(), []);
  const id = query.trim();
  const valid =
    id &&
    id.length <= 200 &&
    !/\p{Cc}/u.test(query) &&
    !list?.models.find(m => m.name === id)?.disabledReason;
  return html`<input
      ref=${input}
      aria-label="Custom model ID"
      placeholder="Enter model ID"
      value=${query}
      onInput=${(/** @type {any} */ e) => search(e.currentTarget.value)}
      onKeyDown=${(/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          if (valid) {
            choose(id);
          }
        }
      }}
    />
    <button type="button" disabled=${!valid} onClick=${() => choose(id)}>
      Use model ID
    </button>`;
};

/**
 * Keep focus in search while arrow keys move through available rows.
 * @param {MenuProps} props - Catalogue and selection
 * @returns {{ query: string; search: Dispatch<StateUpdater<string>>; move: Dispatch<StateUpdater<string | null>>; groups: { label: string; models: Choice[] }[]; active: string | null; current: string | undefined; id: string; ids: Map<string, string>; input: RefObject<HTMLInputElement | null>; key: (event: KeyboardEvent) => void }} The query, search, move and groups.
 */
const useSearch = ({ list, value, choose, initial }) => {
  const [query, search] = useState(initial);
  const [cursor, move] = useState(/** @type {string|null} */ (null));
  const groups = modelGroups(list, value, query);
  const rows = [{ name: '' }, ...groups.flatMap(group => group.models)];
  const names = rows.filter(row => !row.disabledReason).map(row => row.name);
  const active = cursor !== null && names.includes(cursor) ? cursor : null;
  const input = useRef(/** @type {HTMLInputElement|null} */ (null));
  const id = usePrefixedId('models');
  const ids = new Map(rows.map((row, i) => [row.name, `${id}-${i}`]));
  const current = active === null ? undefined : ids.get(active);
  useLayoutEffect(() => {
    if (current) {
      document.getElementById(current)?.scrollIntoView({ block: 'nearest' });
    }
  }, [current]);
  /** @param {KeyboardEvent} event - Search key */
  const key = event => {
    if (event.isComposing) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const match = active ?? names[1];
      if (match !== undefined) {
        choose(match);
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      move(event.key === 'Home' ? names[0] : (names.at(-1) ?? ''));
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const index = names.indexOf(active ?? '');
      move(names[wrapIndex(index, step, names.length)]);
    }
  };
  return {
    query,
    search,
    move,
    groups,
    active,
    current,
    id,
    ids,
    input,
    key,
  };
};

/**
 * @param {MenuProps} props - Model choices
 * @returns {Markup} Pinned default, search results and custom entry
 */
export const ModelMenu = props => {
  const { list, value, unset, choose, refresh } = props;
  const [custom, edit] = useState(false);
  const state = useSearch(props);
  /**
   * @param {Choice} model - Catalogue row
   * @returns {Markup} Markup for the option.
   */
  const option = model =>
    html`<${Option}
      key=${model.name}
      model=${model}
      id=${state.ids.get(model.name)}
      selected=${model.name === value}
      active=${model.name === state.active}
      preferred=${model.aliases?.some(name => list?.preferredModels?.includes(name))}
      choose=${choose}
    />`;
  if (custom) {
    return html`<${CustomModel} list=${list} choose=${choose} />`;
  }
  return html`<div class="model-menu">
    <input
      ref=${state.input}
      role="combobox"
      aria-label="Search models"
      aria-expanded="true"
      aria-autocomplete="list"
      aria-controls=${state.id}
      aria-activedescendant=${state.current}
      placeholder="Search models"
      value=${state.query}
      onInput=${(/** @type {any} */ e) => {
        state.search(e.currentTarget.value);
        state.move(null);
      }}
      onKeyDown=${state.key}
    />
    <div role="listbox" aria-label="Models" id=${state.id}>
      ${option({ name: '', label: unset.label, context: unset.context })}
      <div class="model-results">
        ${state.groups.map(
          group =>
            html`<div role="group" aria-label=${group.label}>
              <div class="model-group" aria-hidden="true">${group.label}</div>
              ${group.models.map(option)}
            </div>`
        )}
      </div>
    </div>
    ${!state.groups.length && list && html`<small role="status">No matching models</small>`}
    <${MenuActions} refresh=${refresh} custom=${() => edit(true)} />
  </div>`;
};

/**
 * @param {{refresh:()=>void,custom:()=>void}} props - Catalogue actions
 * @returns {Markup} Markup for “Refresh models”.
 */
const MenuActions = ({ refresh, custom }) => html`
  <div class="model-scope">
    <button class="small" type="button" onClick=${custom}>
      Other model id…
    </button>
    <${IconButton}
      bordered
      label="Refresh models"
      onClick=${refresh}
      icon="refresh"
    />
  </div>
`;

/**
 * @param {{props:PickerProps,picker:Picker}} options - Active chooser
 * @returns {Markup} Model name and expandable search
 */
export const ModelControl = ({ props, picker }) => {
  const { menu, showMenu, busy, change, unset } = picker;
  const { list } = picker.listing;
  const { value } = props;
  const label = modelChoice(list, value).label;
  const name = value ? label || value : unset.label;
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
    ${!value && unset.hint && html`<small class="model-hint">${unset.hint}</small>`}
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
          unset=${unset}
          value=${value}
          choose=${(/** @type {string} */ model) => change(model, modelEffort(list, model, props.effort || ''))}
          refresh=${() => picker.reload(picker.refresh + 1)}
        />
      </div>`
    }`;
};
