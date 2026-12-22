import { cloneElement, isValidElement, toChildArray } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Use an icon in the row and include its name in the overflow panel.
 * @param {{label:string, icon:string, count?:number, denied?:string|null, dialog?:(close:()=>void)=>Markup, opensDialog?:boolean, onClick?:()=>unknown}} props - Action and presentation
 * @returns {Markup} A labelled, tooltip-equipped action
 */
export const CardAction = ({
  label,
  icon,
  count,
  denied,
  opensDialog,
  onClick,
}) => {
  const name = count ? `${label} (${count} available)` : label;
  return html`<${ActionButton}
    class="small card-action-icon icon ghost"
    title=${name}
    denied=${denied}
    opensDialog=${opensDialog}
    onClick=${onClick ?? (() => {})}
  >
    <${Icon} name=${icon} />
    <span class="card-action-label">${name}</span>
    ${count ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
  <//>`;
};

/**
 * @param {Markup} action - A child of the action row
 * @returns {action is import('preact').VNode<Parameters<typeof CardAction>[0]>} Whether it supplies card action props
 */
const isCardAction = action =>
  isValidElement(action) && action.type === CardAction;

/**
 * @param {Markup} children - Actions in priority order
 * @returns The movable buttons and the active dialog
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
        /** Open the editor independently of the trigger. */
        onClick: () => select(label),
      });
    });
  return { actions, dialog };
};

/**
 * Keep the most important actions inline and reserve room for the visible
 * recovery and destructive controls when deciding what fits.
 * @param {{children?:Markup, leading?:Markup, remove?:Markup}} props - Icon actions in priority order, visible recovery actions and optional removal
 * @returns {Markup} The card's action row
 */
export const CardActions = ({ children, leading, remove }) => {
  const container = useRef(/** @type {HTMLDivElement|null} */ (null));
  const row = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [slots, setSlots] = useState(1);
  useLayoutEffect(() => {
    if (!container.current || !row.current) {
      return undefined;
    }
    const actions = row.current;
    /** Read the slot count selected by the container query. */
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
  return html`<div class="card-actions control-row" data-size="small">
    ${leading}
    <div class="card-action-space" ref=${container}>
      <div class="card-action-row" ref=${row}>
        ${actions.slice(0, inline)}
        ${
          actions.length > inline &&
          html`<${Toggletip}
            label="More"
            class="card-action-menu"
            icon=${html`<${Icon} name="more" />`}
          >
            ${(/** @type {() => void} */ close) =>
              html`<div
                onClick=${(/** @type {MouseEvent} */ event) => {
                  const target = /** @type {Element} */ (event.target).closest(
                    'button'
                  );
                  if (
                    target?.parentElement === event.currentTarget &&
                    !target.hasAttribute('aria-expanded') &&
                    target.getAttribute('aria-disabled') !== 'true'
                  ) {
                    close();
                  }
                }}
              >
                ${actions.slice(inline)}
              </div>`}
          <//>`
        }
      </div>
    </div>
    ${remove && html`<div class="card-action-remove">${remove}</div>`} ${dialog}
  </div>`;
};
