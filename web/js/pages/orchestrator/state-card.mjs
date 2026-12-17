import {
  Badge,
  Card,
  Entry,
  ErrorNotice,
  Loading,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { DASH, duration, plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The state of the orchestrator and what it is doing.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The badges
 */
const StateBadges = ({ data }) =>
  html`<div class="row">
    <${StateBadge} state=${data.state} />
    ${data.busy ? html`<${Badge} tone="info" plain=${true}>working<//>` : null}
    ${data.dialog ? html`<${Badge} tone="warn" plain=${true}>waiting on a dialog<//>` : null}
    ${data.enabled === false ? html`<${Badge} tone="warn" plain=${true}>disabled in settings<//>` : null}
  </div>`;

/**
 * The node the orchestrator runs on, by name when it is this one.
 *
 * @param {any} data - GET /orchestrator/status
 * @returns {string} Name or id, and whether it leads
 */
const nodeOf = data => {
  const thisNode = status.value?.node;
  const name =
    thisNode && data.node === thisNode.id ? thisNode.name : (data.node ?? DASH);

  return `${name}${data.leader ? ' (leader)' : ''}`;
};

/**
 * What the orchestrator owes, and its recent nudges, restarts and errors.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The key-value pairs that apply
 */
const StateHistory = ({ data }) => {
  const pending = data.pending;

  return html`${
    pending
      ? html`<${Entry} term="Waiting for it">
          ${plural(pending.requests ?? 0, 'request')},
          ${plural(pending.jobs ?? 0, 'finished job')},
          ${plural(pending.approvals ?? 0, 'approval')}
        <//>`
      : null
  }
  ${data.lastNudgeAt ? html`<${Entry} term="Last nudge"><${Time} at=${data.lastNudgeAt} /><//>` : null}
  ${data.lastRestartAt ? html`<${Entry} term="Last restart"><${Time} at=${data.lastRestartAt} /><//>` : null}
  ${data.stoppedManually ? html`<${Entry} term="Stopped">by hand; it stays stopped until you start it<//>` : null}
  ${data.error ? html`<${Entry} term="Last error" class="error">${data.error}<//>` : null}`;
};

/**
 * The orchestrator's state as a key-value list.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The list
 */
const StateFacts = ({ data }) =>
  html`<dl class="kv">
    <${Entry} term="State"><${StateBadges} data=${data} /><//>
    ${data.since ? html`<${Entry} term="Since"><${Time} at=${data.since} /><//>` : null}
    <${Entry} term="Provider"
      >${data.provider ?? DASH}${data.model ? ` · ${data.model}` : ''}<//
    >
    <${Entry} term="Mode">${data.mode ?? DASH}<//>
    <${Entry} term="Usage limits"
      ><${UsageWindows} windows=${data.usageWindows}
    /><//>
    <${Entry} term="Node">${nodeOf(data)}<//>
    ${typeof data.idleSec === 'number' ? html`<${Entry} term="Idle">${duration(data.idleSec * 1000)}<//>` : null}
    <${StateHistory} data=${data} />
  </dl>`;

/**
 * The orchestrator's state card.
 *
 * @param
 * {{ state: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> } }}
 * props - The status resource
 * @returns {Markup} The card
 */
export const StateCard = ({ state }) => {
  /** @type {Markup} */
  let body = null;
  if (state.data) {
    body = html`<${StateFacts} data=${state.data} />`;
  } else if (state.loading) {
    body = html`<${Loading} />`;
  }

  return html`<${Card} title="State">
    <${ErrorNotice}
      error=${state.error}
      retry=${state.reload}
      title="The orchestrator module did not answer"
    />
    ${body}
  <//>`;
};
