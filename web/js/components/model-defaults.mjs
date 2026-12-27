/** What the picker shows of the choices nobody made, under its model. */

import { effortNote, SET_HERE } from '../lib/default-model.mjs';
import { html } from '../lib/html.mjs';
import { EffortScale } from './effort-scale.mjs';
import { ProviderDefault } from './provider-default.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Picker, PickerProps} from './model-popover.mjs' */

/** @param {PickerProps} props - Field configuration
 * @returns {boolean} Whether effort changes have somewhere to go
 */
const isEditable = props => Boolean(props.onEffort || props.apply);

/**
 * @param {PickerProps} props - Field configuration
 * @param {Picker} picker - Active chooser
 * @returns {string} The provider the choice is for, empty while unknown
 */
const providerOf = (props, picker) =>
  props.provider || props.inherited || picker.listing.list?.provider || '';

/**
 * @param {PickerProps} props - Field configuration
 * @param {Picker} picker - Active chooser
 * @returns {Markup|null} The effort line, for a model that has levels
 */
export const effortControl = (props, picker) => {
  const { value } = props;
  const { busy, change } = picker;
  const { list, given, stands, levels, named, defaultLevel, ...shown } =
    picker.listing;
  if (!levels.length || !isEditable(props)) {
    return null;
  }
  const note = effortNote({
    provider: providerOf(props, picker),
    set: given.effort,
    level: named,
    model: value || stands,
    known: list,
    inherited: !props.provider,
    overridden: list?.defaults?.effortOverride,
  });
  // The model's line above already says where it was set.
  const said = !value && given.model?.level === 'Provider';
  return html`<${EffortScale}
    levels=${levels}
    index=${shown.index}
    disabled=${shown.disabled}
    defaultLevel=${defaultLevel}
    note=${said && note.hint === SET_HERE ? { ...note, hint: '' } : note}
    chosen=${shown.chosen}
    explicit=${Boolean(props.effort)}
    busy=${busy}
    preview=${picker.previewLevel}
    commit=${(/** @type {string} */ next) => change(value, next)}
  />`;
};

/**
 * Only a picker that stands for a run's choice offers to save it.
 * @param {PickerProps} props - Field configuration
 * @param {Picker} picker - Active chooser
 * @returns {Markup|false} The provider's own default
 */
export const defaultControl = (props, picker) =>
  Boolean(props.defaults) &&
  html`<${ProviderDefault}
    provider=${providerOf(props, picker)}
    editingDefault=${Boolean(props.onProviderDefaultSaved)}
    known=${picker.listing.list}
    value=${props.value}
    effort=${isEditable(props) ? (props.effort ?? '') : ''}
    disabled=${picker.busy || Boolean(props.pending)}
    run=${(
      /** @type {()=>Promise<void>} */ action,
      /** @type {string} */ message
    ) => {
      // The button may be gone once saved.
      picker.modelButton.current?.focus({ preventScroll: true });
      void picker.run(async () => {
        await action();
        props.onProviderDefaultSaved?.();
      }, message);
    }}
  />`;
