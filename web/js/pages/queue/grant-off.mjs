import { UserLink } from '../../components/user-link.mjs';
import { html } from '../../lib/html.mjs';
import { GrantNote } from './grant-note.mjs';

/** @import {Markup} from '../../types.d.ts' */
/** @typedef {{why:string,by?:string,at?:number,changed?:string[]}} GrantEnd */

const list = new Intl.ListFormat('en');

/** @param {GrantEnd} ended - What the daemon recorded
 * @param {Intl.DateTimeFormat} dateTime - How the card writes times
 * @returns {Markup} One sentence on why no grant is in force */
function why({ why: cause, by, at, changed }, dateTime) {
  const who = html`<${UserLink} actor=${by} via="web" />`;
  switch (cause) {
    case 'expired':
      return html`It expired on ${dateTime.format(at)}.`;
    case 'revoked':
      return html`It was revoked by ${who}.`;
    case 'rejection':
      return html`It ended when ${who} withdrew a rejection.`;
    case 'lost':
      return html`It ended because ${who} lost the owner right or the passkey
      behind it.`;
    case 'rules':
      return html`It ended because the landing approval rule changed.`;
    case 'unkeyed':
      return html`It ended with an upgrade, which needs a passkey again.`;
    default: {
      const what = changed?.length ? list.format(changed) : 'queue settings';
      return html`It ended because the ${what} changed.`;
    }
  }
}

/** Why a grant is off, and how it comes back on.
 * @param {{lane:any,dateTime:Intl.DateTimeFormat,mayTurnOn:boolean}} props - The
 * queue, and whether the caller has the button that turns it on
 * @returns {Markup|false|undefined} The note, where there is news to tell */
export function GrantOff({ lane, dateTime, mayTurnOn }) {
  const ended = lane.grantEnded;
  // Where the orchestrator approves, a grant nobody had is no news.
  const told = ended || !lane.orchestratorApproves;
  const next = mayTurnOn
    ? 'Changes need individual approval until you turn it on.'
    : 'An owner can turn it on with a passkey.';
  return (
    told &&
    html`<${GrantNote}
      tone="warn"
      title=${lane.grant ? 'Approval window expired' : 'Landing grant is off'}
    >
      ${ended && why(ended, dateTime)} ${(!ended || !mayTurnOn) && next}
    <//>`
  );
}
