import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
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
 * One address a token was used from, with what the caller calls itself.
 *
 * @param {{ source: TokenSource }} props - The address
 * @returns {Markup} The two
 */
const Source = ({ source }) =>
  html`<code>${source.address}</code>${
      source.client ? html` <span class="muted">${source.client}</span>` : null
    }`;

/**
 * Where a token was used from, the latest address first, and what the guard
 * noted of it without holding it.
 *
 * @param {{ used?: TokenUse }} props - What was seen of the token
 * @returns {Markup | null} The addresses, nothing for a token not seen
 */
export const UsedFrom = ({ used }) => {
  const [latest, ...others] = used?.sources ?? [];
  const noted = used?.activity.wouldHold ?? 0;

  if (!latest) {
    return null;
  }

  return html`<div class="token-sources">
    <div><${Source} source=${latest} /></div>
    ${
      others.length > 0
        ? html`<${Disclosure} label=${`${others.length} more`}>
            <ul>
              ${others.map(
                source =>
                  html`<li>
                    <${Source} source=${source} />,
                    <${Time} at=${source.lastSeen} />
                  </li>`
              )}
            </ul>
          <//>`
        : null
    }
    ${
      noted > 0
        ? html`<${Badge}
            tone="warn"
            detail="The guard let these requests of the last 30 days through and only reported them. The audit log says why."
            >${noted} would be held<//
          >`
        : null
    }
  </div>`;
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
 * @param {{ list: SeenToken[], onAllowed: () => unknown }} props - The tokens,
 * and what to do once one was allowed
 * @returns {Markup | null} The notice, nothing where nothing was held
 */
export const HeldRequests = ({ list, onAllowed }) => {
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
        const { address, tried, line, at } = hold;

        return html`<li>
          <span
            ><strong>${token.label}</strong> from <code>${address}</code>,${' '}
            <${Time} at=${at} />: ${tried || line}</span
          >
          <${ActionButton}
            class="small"
            opensDialog=${true}
            label=${`Allow ${token.label} from ${address}`}
            onClick=${async () => {
              const allowed = await allow(token, hold);

              if (allowed) {
                await onAllowed();
              }
            }}
            >Allow<//
          >
        </li>`;
      })}
    </ul>
  <//>`;
};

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
