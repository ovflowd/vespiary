import { useId } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */
/**
 * @typedef {{ address: string, client: string, lastSeen: number, relayed?: boolean }} TokenSource
 * @typedef {{ address: string, client: string, line: string, tried: string, at: number }} TokenHold
 * @typedef {{ sources: TokenSource[], held?: TokenHold[], activity: { wouldHold: number } }} TokenUse
 * @typedef {{ id: string, label: string, used?: TokenUse }} SeenToken
 */

/**
 * A compact entry point to token activity.
 *
 * @param {{ summary: Markup, title: string, children: Markup }} props - The
 * visible summary, panel title and details
 * @returns {Markup} The trigger and its panel
 */
const ActivityPopover = ({ summary, title, children }) => {
  const id = useId();
  return html`<button
      type="button"
      class="ghost token-activity-trigger"
      popovertarget=${id}
      aria-controls=${id}
    >
      ${summary}<${Icon} name="down" />
    </button>
    <div
      id=${id}
      class="token-activity"
      popover="auto"
      role="group"
      aria-labelledby=${`${id}-title`}
    >
      <div class="row between">
        <strong id=${`${id}-title`}>${title}</strong>
        <button
          type="button"
          class="small icon ghost"
          aria-label="Close token activity"
          popovertarget=${id}
          popovertargetaction="hide"
        >
          <${Icon} name="close" />
        </button>
      </div>
      ${children}
    </div>`;
};

/**
 * The most relevant count to show alongside the time.
 *
 * @param {number} held - Requests the guard refused
 * @param {number} noted - Requests it only reported
 * @param {number} addresses - Recent source addresses
 * @returns {string} A short activity label
 */
const activityCount = (held, noted, addresses) => {
  if (held) {
    return `${held} held`;
  }
  if (noted) {
    return `${noted} flagged`;
  }
  return `${addresses} ${addresses === 1 ? 'address' : 'addresses'}`;
};

/**
 * The token's last use, with addresses and guard activity in a popover.
 *
 * @param {{ token: SeenToken & { lastUsedAt: number | null }, onAllowed?: () => unknown }} props
 * - The token and what to do once an address is allowed
 * @returns {Markup} The last use and any details
 */
export const TokenActivity = ({ token, onAllowed }) => {
  const { lastUsedAt, used } = token;
  const time = html`<${Time} at=${lastUsedAt} compact />`;
  const { sources = [], held: holds = [], activity } = used ?? {};
  const held = holds.length;
  const noted = activity?.wouldHold ?? 0;

  if (!sources.length && !held && !noted) {
    return time;
  }

  const count = activityCount(held, noted, sources.length);

  return html`<${ActivityPopover}
    summary=${html`${time}<${Badge} plain tone=${held || noted ? 'warn' : 'neutral'}>${count}<//>`}
    title=${`Activity for ${token.label}`}
  >
    <${HeldRequests} list=${[token]} onAllowed=${onAllowed} />
    ${
      sources.length > 0 &&
      html`<div>
        <strong>Recent addresses</strong>
        <ul class="token-sources">
          ${sources.map(
            ({ address, client, lastSeen }) =>
              html`<li>
                <code>${address}</code> · <${Time} at=${lastSeen} compact />
                ${client && html`<div class="muted">${client}</div>`}
              </li>`
          )}
        </ul>
      </div>`
    }
    ${
      noted > 0 &&
      html`<div>
        <${Badge} tone="warn">${noted} would be held<//>
        <p>
          The guard let these requests of the last 30 days through and only
          reported them. The audit log says why.
        </p>
      </div>`
    }
  <//>`;
};

/**
 * Asks before a token is allowed from an address, with what is known of who
 * tried. The server then asks for the passkey.
 *
 * @param {SeenToken} token - The token
 * @param {TokenHold} hold - What was held
 * @returns {Promise<boolean>} False when the person backed out
 */
const allow = async (token, { address, client, line, tried }) => {
  const ok = await confirmAction({
    title: 'Allow this token?',
    body: html`<p class="muted small">
        This lets the token take sensitive actions from this address, including
        the held request. Allow only if you or your software tried it, and
        otherwise revoke the token.
      </p>
      <dl class="kv">
        <dt>Token</dt>
        <dd>${token.label}</dd>
        <dt>Address</dt>
        <dd><code>${address}</code></dd>
        <dt>Client</dt>
        <dd>${client || 'not named'}</dd>
        <dt>Held action</dt>
        <dd>${tried || line}</dd>
      </dl>`,
    confirmLabel: 'Allow',
    danger: true,
  });

  if (ok) {
    await api.post(`/tokens/${encodeURIComponent(token.id)}/allow`, {
      address,
    });
    toast('Allowed. Run what was held again.', 'ok');
  }

  return ok;
};

/**
 * What the guard held of the listed tokens, each with the way to allow it.
 * Nothing runs later by itself.
 *
 * @param {{ list: SeenToken[], onAllowed?: () => unknown }} props - The tokens,
 * and what to do once one was allowed
 * @returns {Markup | null} The notice, nothing where nothing was held
 */
const HeldRequests = ({ list, onAllowed }) => {
  // The tokens of one signed-in client share what was held.
  const held = [
    ...new Map(
      list.flatMap(token =>
        (token.used?.held ?? []).map(hold => [
          `${token.label}\n${hold.address}\n${hold.line}`,
          { token, hold },
        ])
      )
    ).values(),
  ];

  if (held.length === 0) {
    return null;
  }

  return html`<${Notice} tone="warn" title="Held by the token guard">
    <p>These were refused, and changed nothing.</p>
    <ul class="token-held">
      ${held.map(({ token, hold }) => {
        const { address, client, tried, line, at } = hold;

        return html`<li>
          <span
            ><strong>${token.label}</strong> from <code>${address}</code>,
            <${Time} at=${at} />: ${tried || line}
            ${client && html`<span class="muted"> · ${client}</span>`}</span
          >
          <${ActionButton}
            class="small"
            opensDialog=${true}
            label=${`Allow ${token.label} from ${address}`}
            onClick=${async () => {
              const allowed = await allow(token, hold);

              if (allowed) {
                await onAllowed?.();
              }
            }}
            >Allow<//
          >
        </li>`;
      })}
    </ul>
  <//>`;
};

/**
 * Keeps held requests reachable when their token is outside the visible rows.
 *
 * @param {{ list: SeenToken[], onAllowed: () => unknown }} props - Tokens
 * outside the page and what to do once an address is allowed
 * @returns {Markup | null} The entry point to those requests
 */
export const OtherHeldRequests = ({ list, onAllowed }) =>
  list.some(token => token.used?.held?.length)
    ? html`<div>
        <${ActivityPopover}
          summary=${html`<${Badge} tone="warn">Other held requests<//>`}
          title="Other held requests"
        >
          <${HeldRequests} list=${list} onAllowed=${onAllowed} />
        <//>
      </div>`
    : null;

/** How many addresses the notice names: each caller may be another. */
const NAMED = 5;

/**
 * Names the addresses that sent forwarding headers without being trusted to.
 * That may be a proxy which hides its callers, or whoever holds a token, so it
 * does not advise trusting one unseen.
 *
 * @param {{ list: { used?: TokenUse }[] }} props - The listed tokens
 * @returns {Markup | null} The notice, nothing where no request had them
 */
export const HiddenOrigins = ({ list }) => {
  const addresses = [
    ...new Set(
      list
        .flatMap(token => token.used?.sources ?? [])
        .filter(source => source.relayed)
        .map(source => source.address)
    ),
  ];
  const more = addresses.length - NAMED;

  if (addresses.length === 0) {
    return null;
  }

  return html`<${Notice}
    tone="warn"
    title="Forwarding headers from an untrusted address"
  >
    <p>
      A request carried forwarding headers from an address that is not
      trusted:${' '}
      <code>${addresses.slice(0, NAMED).join(', ')}</code>${
        more > 0 ? ` and ${more} more` : ''
      }.
      Set <code>VESPIARY_TRUST_PROXY</code> to it only if it is your own reverse
      proxy, whose callers all show its address until then. Anybody else you
      trust this way can name any source address.
    </p>
  <//>`;
};
