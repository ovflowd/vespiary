import { useRef } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { CliCommands } from './cli-commands.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Group project settings under a single status and reset action.
 * @param {{title:string, description:Markup, commands?:string[], count:number, clear:()=>unknown, master?:Markup, clearDisabled?:boolean,dimmed?:boolean, children:Markup, footer?:Markup}} props - Card contents and actions
 * @returns {Markup} Responsive settings grid
 */
export const SettingsCard = ({
  title,
  description,
  commands,
  count,
  clear,
  master,
  clearDisabled,
  dimmed,
  children,
  footer,
}) => {
  const heading = useRef(/** @type {HTMLElement|null} */ (null));
  /** The button leaves with the last change, so focus goes to the title. */
  const clearAll = async () => {
    await clear();
    heading.current?.focus();
  };
  return html`<section class="settings-card" aria-label=${title}>
    <div class="settings-head">
      <div class="settings-line">
        <h3 ref=${heading} tabindex="-1">${title}</h3>
        <span class="settings-status" aria-live="polite"
          >${count > 0 && `${count} changed`}</span
        >
        ${
          count > 0 &&
          html`<button
            type="button"
            class="small ghost"
            disabled=${clearDisabled}
            onClick=${clearAll}
          >
            Reset all
          </button>`
        }
        ${commands && html`<${CliCommands} commands=${commands} />`}
      </div>
      <p class="small muted">${description}</p>
      ${master}
    </div>
    <div class=${classes('settings-grid', dimmed && 'dimmed')}>${children}</div>
    ${footer}
  </section>`;
};

/**
 * One setting: its line, then what it does and, once a project changes it,
 * its editor.
 * @param {{label:string,line:Markup,help?:Markup,children?:Markup,errors?:string[],rowRef?:{current:HTMLElement|null}}} props - Setting and contents
 * @returns {Markup} Field group
 */
export const SettingRow = ({ label, line, help, children, errors, rowRef }) =>
  html`<div class="setting-row" role="group" aria-label=${label} ref=${rowRef}>
    ${line} ${help && html`<div class="muted small">${help}</div>`} ${children}
    ${errors?.length ? html`<div role="alert" class="setting-errors">${errors.map(error => html`<div>${error}</div>`)}</div>` : null}
  </div>`;

/**
 * A setting's name, what it is set to and the way to change it. Only a setting
 * of the project's own is marked, with the value it would go back to. A
 * switch sets its value directly, and a pin keeps the one it inherits.
 * @param {{label:string,source?:string,summary:Markup,local:boolean,toggle?:Markup,onOverride:()=>void,onReset:()=>void}} props - Origin, value and switch
 * @returns {Markup} The setting's first line
 */
export const InheritedField = ({
  label,
  source = 'Global',
  summary,
  local,
  toggle,
  onOverride,
  onReset,
}) =>
  html`<div class="setting-line">
    <div class="settings-line">
      <strong>${label}</strong>
      ${local && html`<span class="settings-status changed">Changed</span>`}
      ${(local || !toggle) && html`<span class="setting-summary">${(local || source !== 'Global') && `${source}: `}${summary}</span>`}
    </div>
    <span class="setting-end">
      ${
        local &&
        html`<${IconButton}
          label=${`Reset ${label}`}
          tooltip="Use the global default"
          icon="undo"
          onClick=${onReset}
        />`
      }
      ${
        !local &&
        html`<${IconButton}
          class="setting-change"
          label=${toggle ? `Pin ${label}` : `Change ${label}`}
          tooltip=${toggle ? 'Keep this value when the global default changes' : undefined}
          icon=${toggle ? 'pin' : 'edit'}
          onClick=${onOverride}
        />`
      }
      ${toggle}
    </span>
  </div>`;
