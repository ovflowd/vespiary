import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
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

/** A grant that is off: why, and for who may give one, the way back on.
 * @param {{lane:any,label:string,dateTime:Intl.DateTimeFormat,turnOn?:()=>Promise<void>}} props - The queue,
 * what turning it on is called, and doing so where the caller may
 * @returns {Markup} The note and the button */
export function GrantOff({ lane, label, dateTime, turnOn }) {
  const ended = lane.grantEnded;
  // Where the orchestrator approves, a grant nobody had is no news.
  const told = ended || !lane.orchestratorApproves;
  const next = turnOn
    ? 'Changes need individual approval until you turn it on.'
    : 'An owner can turn it on with a passkey.';
  return html`${
    told &&
    html`<${GrantNote}
      tone="warn"
      title=${lane.grant ? 'Approval window expired' : 'Landing grant is off'}
    >
      ${ended && why(ended, dateTime)} ${(!ended || !turnOn) && next}
    <//>`
  }
  ${
    turnOn &&
    html`<${ActionButton}
      class="small primary merge-turn-on"
      opensDialog
      onClick=${turnOn}
      ><${Icon} name="check" />${label}<//
    >`
  }`;
}
