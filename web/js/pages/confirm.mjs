import { useEffect, useState } from 'preact/hooks';

import { Card } from '../components/ui/card.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { html } from '../lib/html.mjs';
import { authState } from '../lib/session.mjs';
import { askConfirmation } from '../lib/sudo.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Asks for the passkey for what cannot: the page where an MCP client asks for
 * access and the command line send people here.
 *
 * @returns {Markup} The page
 */
export const ConfirmPage = () => {
  const [confirmed, setConfirmed] = useState(false);
  /** Opens the prompt. */
  const ask = async () => {
    const answer = await askConfirmation(
      'Go on with what sent you here',
      authState.peek()?.session?.confirmationMinutes
    );
    setConfirmed(answer);
  };

  useEffect(() => {
    void ask();
  }, []);

  return html`<${PageHeader} title="Confirm" />
    <${Card} title=${confirmed ? 'Confirmed' : 'Your passkey is needed'}>
      ${
        confirmed
          ? html`<p role="status">
              Go back to where you came from and continue there.
            </p>`
          : html`<p>An application or a command waits for it.</p>
              <button type="button" class="primary" onClick=${ask}>
                Use passkey
              </button>`
      }
    <//>`;
};
