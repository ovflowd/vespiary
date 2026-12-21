import { useState } from 'preact/hooks';

import { checksSummary, worstStatus } from '../lib/checks.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { ChecksList, STATUS_LOOKS } from './checks-list.mjs';
import { CliCommands } from './cli-commands.mjs';
import { Icon } from './icons.mjs';
import { SkeletonText } from './skeleton.mjs';
import { Card, ErrorNotice, Time } from './ui.mjs';

/** @import { CheckItem, Markup } from '../types.d.ts' */

/** @typedef {{label: string, id?: string, checks: CheckItem[], commands: string[], checkedAt?: number, loading?: boolean, error?: Error | null, reload: () => Promise<unknown>}} CardProps */

/**
 * The status and disclosure control share a slot with loading and errors.
 * @param {CardProps & {count:number, open:boolean, toggle:()=>void}} props - Report and disclosure state
 * @returns {Markup} The summary
 */
const Summary = ({ checks, loading, error, count, open, toggle }) => {
  if (loading && !checks.length) {
    return html`<${SkeletonText} count=${1} label="Running checks…" />`;
  }
  if (error) {
    return html`<${ErrorNotice} error=${error} />`;
  }
  if (!checks.length) {
    return 'No checks to run';
  }
  const look = STATUS_LOOKS[worstStatus(checks)];
  const summary = count
    ? `${count} of ${checks.length} ${checks.length === 1 ? 'check needs' : 'checks need'} attention`
    : checksSummary(checks);
  return html`<button
    type="button"
    class="ghost checks-toggle"
    aria-expanded=${open}
    onClick=${toggle}
  >
    <span class=${`checks-summary tone-${look.tone}`}
      ><${Icon} name=${look.icon} />${summary}</span
    >
    <${Icon} name="down" />
  </button>`;
};

/**
 * Shows only problems until the reader asks for every result.
 * @param {CardProps & {problems:CheckItem[]}} props - Report and failing subset
 * @returns {Markup} The card
 */
const Report = props => {
  const {
    problems,
    label,
    id,
    checks,
    commands,
    checkedAt,
    loading,
    error,
    reload,
  } = props;
  const count = problems.length;
  const [open, setOpen] = useState(count > 0);
  const [all, setAll] = useState(false);
  const filtered = count > 0 && count < checks.length && !all;
  return html`<${Card} id=${id} label=${label} class="stack">
    <div class="row between">
      <div class="row">
        <${Summary}
          ...${props}
          count=${count}
          open=${open}
          toggle=${() => setOpen(!open)}
        />
        ${checkedAt === 0 && html`<span class="muted small">Not checked yet</span>`}
        ${checkedAt ? html`<span class="muted small">checked <${Time} at=${checkedAt} /></span>` : null}
      </div>
      <div class="row">
        <${ActionButton} class="small" disabled=${loading} onClick=${reload}
          ><${Icon} name="refresh" />Check again<//
        >
        <${CliCommands} commands=${commands} />
      </div>
    </div>
    ${
      checks.length > 0 &&
      !error &&
      open &&
      html` <${ChecksList}
          rowsOnly
          checks=${filtered ? problems : checks}
          label=${label}
        />
        ${filtered && html`<button type="button" class="small ghost" onClick=${() => setAll(true)}>Show all checks</button>`}`
    }
  <//>`;
};

/**
 * Reset disclosure when the set of problems changes so new failures appear.
 * @param {CardProps} props - Results and actions
 * @returns {Markup} The status card
 */
export const ChecksCard = props => {
  const problems = props.checks.filter(
    check => check.status === 'warn' || check.status === 'fail'
  );
  const signature = JSON.stringify(
    problems.map(check => [check.key, check.status])
  );
  return html`<${Report} key=${signature} ...${props} problems=${problems} />`;
};
