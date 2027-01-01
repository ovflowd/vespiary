import { Entry } from '../../components/key-values.mjs';
import { acpUse } from '../../lib/acp-use.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What a job says of how it ran: the model it fell back from, and the ACP
 * adapter it was handed to, which is outside code, or why the CLI ran instead.
 *
 * @param {{ metadata?: Record<string, any> }} props - The job's metadata
 * @returns {Markup} The entries, none for a job without either
 */
export const RunNotes = ({ metadata }) => {
  const fallback = metadata?.fallback?.reason;
  const acp = acpUse(metadata?.acp);

  return html`${typeof fallback === 'string' ? html`<${Entry} term="Fallback">${fallback}<//>` : null}
  ${acp ? html`<${Entry} term="ACP adapter">${acp}<//>` : null}`;
};
