import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Card, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

const ATTACH = 'vespiary orchestrator attach';
const RAW_ATTACH = 'tmux -L vespiary attach -r -t vespiary-orchestrator';

/** How often the pane reloads while live. */
const PANE_REFRESH_MS = 5000;

/**
 * Why there is no pane: a 503 says so in plain words, anything else is an
 * error.
 *
 * @param {{ error: Error | null, retry: () => void }} props - The load error
 * and a retry
 * @returns {Markup} The note or error
 */
const PaneError = ({ error, retry }) =>
  error instanceof ApiError && error.status === 503
    ? html`<p class="muted">${error.message}.</p>`
    : html`<${ErrorNotice}
        error=${error}
        retry=${retry}
        title="No pane snapshot"
      />`;

/**
 * A read-only snapshot of the orchestrator's tmux pane, refreshed every few
 * seconds.
 *
 * @param {{ attach?: { socket: string, session: string } }} props - Where the
 * tmux session lives
 * @returns {Markup} The card
 */
export const PaneSnapshot = ({ attach }) => {
  const [live, setLive] = useState(true);
  const pane = useResource(
    signal => api.get('/orchestrator/pane', { signal }),
    [],
    { intervalMs: live ? PANE_REFRESH_MS : undefined }
  );
  const data = pane.data;
  const text = typeof data === 'string' ? data : (data?.text ?? '');
  /** @type {Markup} */
  let body = null;
  if (pane.loading) {
    body = html`<${Loading} />`;
  } else if (!pane.error) {
    body = html`<pre
      class="log tall"
      tabindex="0"
      aria-label="Orchestrator pane (read-only)"
    >
${text || '(empty)'}</pre>`;
  }

  return html`<${Card}
    title="Pane"
    actions=${html`<${CheckField}
        label="Refresh every 5 s"
        checked=${live}
        onChange=${setLive}
      />
      <${ActionButton} class="small" onClick=${pane.reload}
        ><${Icon} name="refresh" />Refresh<//
      >`}
  >
    <${PaneError} error=${pane.error} retry=${pane.reload} />
    ${body}
    <p class="muted small">
      Read-only snapshot. To type into the session, attach from the server:
      <code>${ATTACH}</code> (or
      <code
        >${attach ? `tmux -L ${attach.socket} attach -r -t ${attach.session}` : RAW_ATTACH}</code
      >
      to watch without typing).
    </p>
  <//>`;
};
