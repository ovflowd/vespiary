import { Disclosure } from '../../components/disclosure.mjs';
import { Notice } from '../../components/notice.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */
/**
 * @typedef {{ address: string, client: string, lastSeen: number, relayed?: boolean }} TokenSource
 * @typedef {{ sources: TokenSource[], activity: { wouldHold: number } }} TokenUse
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
 * noted of it. The guard only reports so far.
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
            detail="The guard would have held these requests of the last 30 days. It only reports for now, and the audit log says why."
            >${noted} would be held<//
          >`
        : null
    }
  </div>`;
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
