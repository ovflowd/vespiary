import {
  checksSummary,
  checkStatus,
  sortChecks,
  worstStatus,
} from '../lib/checks.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CopyValue } from './buttons/copy-value.mjs';
import { Icon } from './icons.mjs';
import { SkeletonRow } from './skeleton.mjs';
import { Empty } from './ui/empty.mjs';

/** @import { CheckAction, CheckItem, CheckStatus, Markup } from '../types.d.ts' */

/**
 * The icon, tone and word of each status. The icons differ in shape and the
 * word is the icon's accessible name, so the colour is never the only cue.
 *
 * @type {Readonly<Record<CheckStatus, { icon: string, tone: string, word: string }>>}
 */
export const STATUS_LOOKS = Object.freeze({
  fail: { icon: 'close', tone: 'danger', word: 'Failed' },
  warn: { icon: 'alert', tone: 'warn', word: 'Warning' },
  info: { icon: 'info', tone: 'info', word: 'Note' },
  skip: { icon: 'minus', tone: 'neutral', word: 'Skipped' },
  ok: { icon: 'check', tone: 'ok', word: 'Passed' },
});

/**
 * What a row offers to fix its check: a command with a copy button, or a
 * link. Every row's button reads "Copy", so its accessible name says which
 * check's fix it copies.
 *
 * @param {{ action: CheckAction, name: string }} props - The action and the
 * check's name
 * @returns {Markup} The action
 */
const RowAction = ({ action, name }) =>
  'command' in action
    ? html`<div class="check-action">
        <${CopyValue}
          value=${action.command}
          label="Copy"
          name=${`Copy fix for ${name}`}
        />
      </div>`
    : html`<div class="check-action">
        <a href=${action.href}>${action.label}</a>
      </div>`;

/**
 * One check: its status icon, its name, what it found and how to fix it.
 *
 * @param {{ check: CheckItem }} props - The check
 * @returns {Markup} The list item
 */
const CheckRow = ({ check }) => {
  const look = STATUS_LOOKS[checkStatus(check.status)];

  return html`<li class=${`check-row tone-${look.tone}`}>
    <span class="check-icon"
      ><${Icon} name=${look.icon} label=${look.word}
    /></span>
    <div class="check-body">
      <span class="check-name"
        >${check.href ? html`<a href=${check.href}>${check.name}</a>` : check.name}</span
      >
      ${check.recheck && html`<${ActionButton} class="small icon" label=${`Re-check ${check.name}`} onClick=${check.recheck}><${Icon} name="refresh" /><//>`}
      ${check.message ? html`<span class="check-message">${check.message}</span>` : null}
      ${check.hint && html`<span class="muted small">${check.hint}</span>`}
      ${check.action ? html`<${RowAction} action=${check.action} name=${check.name} />` : null}
    </div>
  </li>`;
};

/**
 * Doctor-style checks as one list: a summary line, then each check with its
 * status icon, name, message and, when it has one, the command or link that
 * fixes it. Problems come first, failures before warnings. While the checks
 * load the summary says so; with none, the empty state shows.
 *
 * @param
 * {{ checks: CheckItem[], label: string, loading?: boolean, rowsOnly?: boolean, empty?: Markup }}
 * props - The checks in any order, the list's accessible name, `loading`
 * while they are (re)loaded, and what shows without any
 * @returns {Markup} The summary and the list, or the loading or empty state
 */
export const ChecksList = ({ checks, label, loading, rowsOnly, empty }) => {
  if (checks.length === 0) {
    if (loading) {
      return html`<${SkeletonRow} label="Running checks…" />`;
    }

    return empty ?? html`<${Empty} title="No checks to run" />`;
  }

  const look = STATUS_LOOKS[worstStatus(checks)];

  return html`<div class="checks">
    ${
      !rowsOnly &&
      html`<p class=${`checks-summary tone-${look.tone}`}>
        <${Icon} name=${look.icon} />${checksSummary(checks)}
      </p>`
    }
    <ul
      class="checks-list"
      aria-label=${label}
      aria-busy=${loading ? 'true' : undefined}
    >
      ${sortChecks(checks).map(check => html`<${CheckRow} key=${check.key} check=${check} />`)}
    </ul>
  </div>`;
};
