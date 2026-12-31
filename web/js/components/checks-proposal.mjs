import { html } from '../lib/html.mjs';
import { commandText } from '../lib/policy-draft.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { LogBox } from './log-box.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{commands?:string[][], setup?:string, source?:string, quote?:string}} ProposedChecks */

/**
 * The commands an agent proposes as checks, each on its own so a long one
 * never reads as two, and where it says it found them. Nobody checked the place
 * and the quote, so their terms name the agent. Neither is Markdown: a link in
 * them would look like Vespiary's own.
 *
 * @param {{ action: ProposedChecks }} props - The proposal
 * @returns {Markup} The commands and their source
 */
export const ChecksProposal = ({
  action: { commands = [], setup, source, quote },
}) =>
  html`<strong>${commands.length > 1 ? 'Commands' : 'Command'}</strong>
    ${commands.map((command, index) => html`<${LogBox} key=${index} label=${`Command ${index + 1}`} text=${commandText(command)} />`)}
    ${
      setup &&
      html`<strong>Setup command</strong>
        <${LogBox} label="Setup command" text=${setup} />`
    }
    <${KeyValues} small>
      <${Entry} term="The agent read it in">${source}<//>
      ${quote && html`<${Entry} term="Its quote"><q>${quote}</q><//>`}
    <//>`;
