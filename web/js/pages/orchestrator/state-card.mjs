import { Entry, KeyValues } from '../../components/key-values.mjs';
import {
  Badge,
  Card,
  ErrorNotice,
  Loading,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { compact, DASH, duration, plural, usd } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** What a human does about each sign-in or first-run screen. */
const SCREEN_HINTS = Object.freeze({
  login:
    'Its CLI has no usable login: add an account or finish signing one in (vespiary accounts add, vespiary accounts login) and it restarts once the login file is written (else vespiary orchestrator restart), or sign in through vespiary orchestrator attach.',
  setup:
    'Its CLI waits on first-run setup (theme, security notes, folder trust or API key confirmation): finish it through vespiary orchestrator attach, or restart it.',
});

/**
 * The state of the orchestrator and what it is doing.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The badges
 */
const StateBadges = ({ data }) =>
  html`<div class="row">
    <${StateBadge} state=${data.state} />
    ${data.busy && data.state !== 'working' ? html`<${Badge} tone="info" plain=${true}>working<//>` : null}
    ${data.usageLimited ? html`<${Badge} tone="warn" plain=${true}>paused on a usage limit<//>` : null}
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
 * Its tokens today, with their cost when the provider reports one.
 *
 * @param {any} data - GET /orchestrator/status
 * @returns {string} e.g. `4.4M · $18.42`, or a dash before its first turn
 */
const tokensToday = data => {
  const usage = data.usageToday;
  if (!usage) {
    return DASH;
  }

  const tokens = compact(usage.inputTokens + usage.outputTokens);

  return usage.costUsd ? `${tokens} · ${usd(usage.costUsd)}` : tokens;
};

/**
 * What the orchestrator owes, and its recent nudges, restarts and errors.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The key-value pairs that apply
 */
const StateHistory = ({ data }) => {
  const pending = data.pending;

  const screen =
    SCREEN_HINTS[/** @type {keyof typeof SCREEN_HINTS} */ (data.screen)];

  return html`${screen ? html`<${Entry} term="Needs you">${screen}<//>` : null}
  ${
    pending
      ? html`<${Entry} term="Waiting for it">
          ${plural(pending.requests ?? 0, 'request')},
          ${plural(pending.jobs ?? 0, 'finished job')},
          ${plural(pending.approvals ?? 0, 'approval')}
        <//>`
      : null
  }
  ${data.wakeReason ? html`<${Entry} term="Wake">waiting to wake: ${data.wakeReason}<//>` : null}
  ${data.lastHeartbeatAt ? html`<${Entry} term="Last heartbeat"><${Time} at=${data.lastHeartbeatAt} /><//>` : null}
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
  html`<${KeyValues}>
    <${Entry} term="State"><${StateBadges} data=${data} /><//>
    ${data.doctor ? html`<${Entry} term="Doctor">${data.doctor.state} ${data.stuck ? html`<${Badge} tone="warn">stuck: ${data.stuck}<//>` : null} ${data.doctor.paused ? 'Recovery paused' : ''}<//>` : null}
    ${data.doctor?.lastAction ? html`<${Entry} term="Last recovery">${data.doctor.lastAction.action} · ${data.doctor.lastAction.outcome} <${Time} at=${data.doctor.lastAction.at} /><//>` : null}
    ${data.since ? html`<${Entry} term="Since"><${Time} at=${data.since} /><//>` : null}
    <${Entry} term="Provider"
      >${data.provider ?? DASH}${data.model ? ` · ${data.model}` : ''}${data.effort ? ` · ${data.effort}` : ''}<//
    >
    <${Entry} term="Mode"
      >${data.mode ?? DASH}${data.modeChange ? ` · ${data.modeChange}` : ''}<//
    >
    <${Entry} term="Usage limits"
      ><${UsageWindows} windows=${data.usageWindows}
    /><//>
    <${Entry} term="Holds"
      >${plural(data.claims ?? 0, 'request or finished job', 'requests and finished jobs')}<//
    >
    <${Entry} term="Tokens today">${tokensToday(data)}<//>
    <${Entry} term="Node">${nodeOf(data)}<//>
    ${typeof data.idleSec === 'number' ? html`<${Entry} term="Idle">${duration(data.idleSec * 1000)}<//>` : null}
    <${StateHistory} data=${data} />
  <//>`;

/**
 * The orchestrator's state card, with its controls in the header.
 *
 * @param
 * {{ state: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }, actions?: Markup }}
 * props - The status resource, and the buttons that act on the session
 * @returns {Markup} The card
 */
export const StateCard = ({ state, actions }) => {
  /** @type {Markup} */
  let body = null;
  if (state.data) {
    body = html`<${StateFacts} data=${state.data} />`;
  } else if (state.loading) {
    body = html`<${Loading} />`;
  }

  return html`<${Card} title="State" class="controls-card" actions=${actions}>
    <${ErrorNotice}
      error=${state.error}
      retry=${state.reload}
      title="The orchestrator module did not answer"
    />
    ${body}
  <//>`;
};
