import { cloneElement, isValidElement, toChildArray } from 'preact';
import { useContext, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { InMenu } from '../lib/menu.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { ComponentChildren } from 'preact' */
/** @import { VNode } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Use an icon in the row and include its name in the overflow panel, or
 * `text` there where the card already says what the action is about.
 * @param {{label:string, text?:string, icon:string, count?:number, denied?:string|null, dialog?:(close:()=>void)=>Markup, opensDialog?:boolean, onClick?:()=>unknown}} props - Action and presentation
 * @returns {Markup} A labelled, tooltip-equipped action
 */
export const CardAction = ({
  label,
  text = label,
  icon,
  count,
  denied,
  opensDialog,
  onClick,
}) => {
  const menu = useContext(InMenu);
  const available = count ? ` (${count} available)` : '';
  const name = `${label}${available}`;
  const words = menu ? `${text}${available}` : name;
  return html`<${ActionButton}
    class=${classes('small card-action-icon ghost', !menu && 'icon')}
    label=${words === name ? undefined : name}
    title=${menu ? undefined : name}
    denied=${denied}
    opensDialog=${opensDialog}
    onClick=${onClick ?? (() => {})}
  >
    <${Icon} name=${icon} />
    <span class=${classes('card-action-label', !menu && 'sr-only')}
      >${words}</span
    >
    ${count ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
  <//>`;
};

/**
 * @param {Markup} action - A child of the action row
 * @returns {action is VNode<Parameters<typeof CardAction>[0]>} Whether it supplies card action props
 */
const isCardAction = action =>
  isValidElement(action) && action.type === CardAction;

/**
 * Returns the movable buttons and the active dialog.
 * @param {Markup} children - Actions in priority order
 * @returns {{ actions: (string | number | VNode<any> | VNode<{}>)[]; dialog: ComponentChildren }} The actions and dialog.
 */
const useCardActions = children => {
  // Only triggers change parents. Keep the active editor mounted beside the row.
  const [active, select] = useState(/** @type {string|null} */ (null));
  let dialog = /** @type {Markup} */ (null);
  const actions = toChildArray(children)
    .filter(Boolean)
    .map(action => {
      if (!isCardAction(action)) {
        return action;
      }
      const { label, dialog: render } = action.props;
      if (!render) {
        return action;
      }
      if (active === label) {
        dialog = render(() => select(null));
      }
      return cloneElement(action, {
        opensDialog: true,
        /**
         * Open the editor independently of the trigger.
         * @returns {void} No return value.
         */
        onClick: () => select(label),
      });
    });
  return { actions, dialog };
};

/**
 * Keep the most important actions inline and reserve room for the visible
 * recovery and destructive controls when deciding what fits.
 * @param {{children?:Markup, leading?:Markup, remove?:Markup, stacked?:boolean}} props - Icon actions in priority order, visible recovery actions, optional removal and whether the recovery actions take a line of their own
 * @returns {Markup} The card's action row
 */
export const CardActions = ({ children, leading, remove, stacked }) => {
  const container = useRef(/** @type {HTMLDivElement|null} */ (null));
  const row = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [slots, setSlots] = useState(1);
  useLayoutEffect(() => {
    if (!container.current || !row.current) {
      return undefined;
    }
    const actions = row.current;
    /**
     * Read the slot count selected by the container query.
     * @returns {void} No return value.
     */
    const resize = () =>
      setSlots(
        Number(getComputedStyle(actions).getPropertyValue('--action-slots'))
      );
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const { actions, dialog } = useCardActions(children);
  const inline = actions.length > slots ? Math.max(0, slots - 1) : slots;
  return html`<div
    class=${classes('card-actions control-row', stacked && 'stacked')}
    data-size="small"
  >
    ${leading}
    <div class="card-action-space" ref=${container}>
      <div class="card-action-row" ref=${row}>
        ${actions.slice(0, inline)}
        ${
          actions.length > inline &&
          html`<${Toggletip}
            label="More"
            icon=${html`<${Icon} name="more" />`}
            closeOnSelect
            alignEnd
            >${actions.slice(inline)}<//
          >`
        }
      </div>
    </div>
    ${remove && html`<div class="card-action-remove">${remove}</div>`} ${dialog}
  </div>`;
};
