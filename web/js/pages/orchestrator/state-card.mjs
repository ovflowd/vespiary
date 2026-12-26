import { AgentLabel } from '../../components/agent-label.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { StartFailure } from '../../components/terms.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import {
  ago,
  compact,
  DASH,
  dateTime,
  plural,
  providerLabel,
  usd,
} from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { choiceName } from '../../lib/setting-names.mjs';
import { status } from '../../lib/status.mjs';
import { useTick } from '../../lib/use-poll.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** What a human does about each sign-in or first-run screen. */
const SCREEN_HINTS = Object.freeze({
  login:
    'Its CLI has no usable login: add an account or finish signing one in (vespiary accounts add, vespiary accounts login) and it restarts once the login file is written (else vespiary orchestrator restart), or sign in through vespiary orchestrator attach.',
  setup:
    'Its CLI waits on first-run setup (theme, security notes, folder trust or API key confirmation): finish it through vespiary orchestrator attach, or restart it.',
});

/**
 * How long a state has lasted.
 *
 * @param {number} since - When it began
 * @returns {string} e.g. `for 3 min`, or `just now`
 */
const lasted = since => {
  const past = ago(since, true);

  return past.endsWith(' ago') ? `for ${past.slice(0, -4)}` : 'just now';
};

/**
 * The state of the orchestrator, for how long, and what it is doing.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The badges
 */
const StateBadges = ({ data }) =>
  html`<div class="row">
    <${StateBadge} state=${data.state} />
    ${data.since ? html`<${Tooltip} content=${dateTime(data.since)}><span>${lasted(data.since)}</span><//>` : null}
    ${data.busy && data.state !== 'working' ? html`<${Badge} tone="info" plain=${true}>Working<//>` : null}
    ${data.usageLimited ? html`<${Badge} tone="warn" plain=${true}>Paused on a usage limit<//>` : null}
    ${data.dialog ? html`<${Badge} tone="warn" plain=${true}>Waiting on a dialog<//>` : null}
    ${data.enabled === false ? html`<${Badge} tone="warn" plain=${true}>Off in settings<//>` : null}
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
 * @returns {string} e.g. `4.4M · $18.42`
 */
const tokensToday = ({ usageToday: usage }) => {
  const tokens = compact(usage.inputTokens + usage.outputTokens);

  return usage.costUsd ? `${tokens} · ${usd(usage.costUsd)}` : tokens;
};

/**
 * What the orchestrator owes, and its recent nudges, restarts and errors.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The key-value pairs that apply
 */
export const StateHistory = ({ data }) => {
  const pending = data.pending;
  const waiting = status.value?.approvals.pending ?? 0;

  const screen =
    SCREEN_HINTS[/** @type {keyof typeof SCREEN_HINTS} */ (data.screen)];

  return html`${screen ? html`<${Entry} term="Needs you">${screen}<//>` : null}
  ${
    pending
      ? html`<${Entry} term="Waiting for it">
          ${plural(pending.requests ?? 0, 'request')},
          ${plural(pending.jobs ?? 0, 'finished job')},
          ${plural(pending.approvals ?? 0, 'decided approval')}
        <//>`
      : null
  }
  ${waiting > 0 ? html`<${Entry} term="Waiting for you">${plural(waiting, 'approval')}<//>` : null}
  ${data.wakeReason ? html`<${Entry} term="Wake">waiting to wake: ${data.wakeReason}<//>` : null}
  ${data.lastHeartbeatAt ? html`<${Entry} term="Last heartbeat"><${Time} at=${data.lastHeartbeatAt} /><//>` : null}
  ${data.lastNudgeAt ? html`<${Entry} term="Last nudge"><${Time} at=${data.lastNudgeAt} /><//>` : null}
  ${data.lastRestartAt ? html`<${Entry} term="Last restart"><${Time} at=${data.lastRestartAt} /><//>` : null}
  ${data.stoppedManually ? html`<${Entry} term="Stopped">by hand; it stays stopped until you start it<//>` : null}
  ${data.error ? html`<${Entry} term="Last error" class="error"><${StartFailure} source=${data} /><//>` : null}`;
};

/**
 * The provider that stands in for the configured one during an outage.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The key-value pair, if it applies
 */
const StandsIn = ({ data: { provider, failover } }) => {
  if (!failover) {
    return null;
  }
  const { from, since, reason } = failover;
  const swap = `${providerLabel(provider)} instead of ${providerLabel(from)}, since `;

  return html`<${Entry} term="Runs on"
    >${swap}<${Time} at=${since} />: ${reason}<//
  >`;
};

/**
 * The orchestrator's state as a key-value list.
 *
 * @param {{ data: any }} props - GET /orchestrator/status
 * @returns {Markup} The list
 */
const StateFacts = ({ data }) => {
  useTick();
  return html`<${KeyValues}>
    <${Entry} term="Now"><${StateBadges} data=${data} /><//>
    <${Entry} term="Agent"
      >${data.provider ? html`<${AgentLabel} agent=${{ ...data, accountId: data.session?.accountId }} />` : DASH}${data.modelChange ? ` · ${data.modelChange}` : ''}<//
    >
    <${StandsIn} data=${data} />
    <${Entry} term="Mode"
      >${data.mode ? choiceName('orchestrator.mode', data.mode) : DASH}${data.modeChange ? ` · ${data.modeChange}` : ''}<//
    >
    ${data.usageWindows?.length ? html`<${Entry} term="Usage limits"><${UsageWindows} windows=${data.usageWindows} /><//>` : null}
    ${data.claims ? html`<${Entry} term="Working on">${plural(data.claims, 'request or finished job', 'requests and finished jobs')}<//>` : null}
    ${data.usageToday ? html`<${Entry} term="Tokens today">${tokensToday(data)}<//>` : null}
    <${Entry} term="Node">${nodeOf(data)}<//>
    ${data.doctor ? html`<${Entry} term="Doctor">${data.doctor.phase}${data.doctor.blocked ? ` · ${data.doctor.blockedReason ?? 'waiting for a safe prompt'}` : ''}${data.doctor.lastStatusAt ? html` · last status <${Time} at=${data.doctor.lastStatusAt} />` : null}<//>` : null}
    <${StateHistory} data=${data} />
  <//>`;
};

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
    return html`<${SkeletonCard} label="Loading orchestrator state" />`;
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
