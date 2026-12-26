import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * @param {string} level - Catalogue value
 * @returns {string} Accessible effort name
 */
export const levelName = level =>
  level ? level[0].toUpperCase() + level.slice(1) : 'Default';

/**
 * @typedef {{levels:string[],disabled:Record<string,string>,index:number,defaultLevel:string,note:{chip:string,hint:string},chosen:boolean,explicit:boolean,busy:boolean,preview:(level:string)=>void,commit:(level:string)=>void}} ScaleProps
 */

/**
 * @param {ScaleProps} props - Discrete positions
 * @returns {{ end: number; move: (event: KeyboardEvent) => void; drag: (event: Event) => string; }} Keyboard and pointer handlers
 */
const controls = ({ levels, index, disabled, busy, commit }) => {
  const end = levels.length - 1;
  /** @param {number} start - Requested tick
   * @param {number} step - Direction to skip unavailable ticks
   * @returns {number} Selectable position
   */
  const resolve = (start, step) => {
    let position = start;
    while (levels[position] && disabled[levels[position]]) {
      position += step;
    }
    return levels[position] ? position : index;
  };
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
    const position = positions[event.key];
    if (typeof position === 'number') {
      const forward = ['Home', 'ArrowUp', 'ArrowRight'].includes(event.key);
      const next = resolve(position, forward ? 1 : -1);
      event.preventDefault();
      if (!busy && next !== index) {
        commit(levels[next]);
      }
    }
  };
  /** @param {Event} event - Native range input
   * @returns {string} Nearest selectable tick in the drag direction
   */
  const drag = event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    const position = input.valueAsNumber;
    const next = resolve(position, position > index ? 1 : -1);
    input.valueAsNumber = next;
    return levels[next];
  };
  return { end, move, drag };
};

/**
 * @param {ScaleProps} props - Discrete positions
 * @returns {string} What the slider reads out
 */
const valueText = ({ levels, index, chosen, defaultLevel }) => {
  if (chosen) {
    return levelName(levels[index]);
  }
  return defaultLevel ? `Default, ${defaultLevel}` : 'Default';
};

/**
 * The default has a ring of its own, apart from the dot of a chosen level.
 *
 * @param {ScaleProps} props - Discrete positions
 * @returns {Markup} Native range with visible level labels
 */
export const EffortScale = props => {
  const { end, move, drag } = controls(props);
  const {
    levels,
    index,
    defaultLevel,
    note,
    chosen,
    explicit,
    busy,
    disabled,
    preview,
    commit,
  } = props;
  return html`<div class="model-effort">
    <div class="model-default">
      <span class="effort-chip">${note.chip}</span>
      ${explicit && html`<button type="button" class="small" disabled=${busy} onClick=${() => commit('')}>Use default</button>`}
    </div>
    <div class="model-captions">
      <small>Faster</small><small>Smarter</small>
    </div>
    <div class="model-scale">
      ${levels.map((item, i) => html`<span aria-hidden="true" class=${chosen && i === index ? 'current' : ''} data-filled=${chosen && i < index} data-default=${item === defaultLevel}></span>`)}
      <input
        type="range"
        aria-disabled=${busy || !end}
        min="0"
        max=${end}
        value=${index}
        aria-label="Effort"
        aria-valuetext=${valueText(props)}
        onKeyDown=${move}
        onInput=${(/** @type {Event} */ e) => !busy && preview(drag(e))}
        onChange=${(/** @type {Event} */ e) => !busy && commit(drag(e))}
      />
    </div>
    <div class="model-labels">
      ${levels.map((item, i) => html`<${Tooltip} content=${disabled[item]}><button type="button" class="small" aria-pressed=${chosen && i === index} aria-description=${item === defaultLevel ? 'Default' : undefined} disabled=${busy} aria-disabled=${Boolean(disabled[item])} onClick=${() => !disabled[item] && commit(item)}>${item}</button><//>`)}
    </div>
    ${note.hint && html`<small class="model-hint">${note.hint}</small>`}
  </div>`;
};
