import { classes, html } from '../lib/html.mjs';
import { CopyButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Group project settings under a single status and reset action.
 * @param {{title:string, description:Markup, count:number, clear:()=>void, master?:Markup, clearDisabled?:boolean,dimmed?:boolean, children:Markup, footer?:Markup}} props - Card contents and actions
 * @returns {Markup} Responsive settings grid
 */
export const SettingsCard = ({
  title,
  description,
  count,
  clear,
  master,
  clearDisabled,
  dimmed,
  children,
  footer,
}) =>
  html`<section class="settings-card" aria-label=${title}>
    <div class="settings-head">
      <div class="settings-line">
        <h3>${title}</h3>
        <span
          class=${classes('settings-status', count > 0 && 'changed')}
          aria-live="polite"
        >
          ${count ? `${count} override${count === 1 ? '' : 's'}` : 'Using inherited settings'}
        </span>
        <button
          type="button"
          class="small ghost"
          disabled=${!count || clearDisabled}
          onClick=${clear}
        >
          Clear overrides
        </button>
      </div>
      <p class="small muted">${description}</p>
      ${master}
    </div>
    <div class=${classes('settings-grid', dimmed && 'dimmed')}>${children}</div>
    ${footer}
  </section>`;

/**
 * Label a control and expose its exact key only through the copy tooltip.
 * @param {{label:string,path:string,help?:Markup,action?:Markup,children:Markup,errors?:string[]}} props - Setting metadata and contents
 * @returns {Markup} Field group
 */
export const SettingRow = ({ label, path, help, action, children, errors }) =>
  html`<div class="setting-row" role="group" aria-label=${label}>
    <div class="settings-line">
      <strong>${label}</strong>
      <${CopyButton} compact text=${path} label=${`Copy ${path}`} />
      ${action}
    </div>
    ${help && html`<div class="muted small">${help}</div>`} ${children}
    ${errors?.length ? html`<div role="alert" class="setting-errors">${errors.map(error => html`<div>${error}</div>`)}</div>` : null}
  </div>`;

/**
 * Keep the inherited value visible after a project pins its own value.
 * @param {{label:string,source?:string,summary:Markup,local:boolean,onOverride:()=>void,onReset:()=>void,children:Markup}} props - Override state and editor
 * @returns {Markup} Inheritance controls
 */
export const InheritedField = ({
  label,
  source = 'global',
  summary,
  local,
  onOverride,
  onReset,
  children,
}) =>
  html`<div class="setting-inheritance">
      <span class="setting-origin"
        >${local ? `From ${source}` : `Inherited from ${source}`}</span
      >
      <span class="setting-summary">${summary}</span>
      ${
        local
          ? html`<${Tooltip} content="Reset to inherited" toggleOnClick=${false}
              ><button
                type="button"
                class="small icon ghost"
                aria-label=${`Reset ${label} to inherited`}
                onClick=${onReset}
              >
                <${Icon} name="refresh" /></button
            ><//>`
          : html`<button
              type="button"
              class="small ghost"
              aria-label=${`Override ${label}`}
              onClick=${onOverride}
            >
              Override
            </button>`
      }
    </div>
    ${local && children}`;
