import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { LogBox } from '../../components/log-box.mjs';
import { Card, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { atEnd, terminalColumns } from './terminal.mjs';

/** @import { Markup } from '../../types.d.ts' */

const RAW_ATTACH = 'tmux -L vespiary attach -r -t =vespiary-orchestrator';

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
 * The pane's text, drawn like the terminal it came from: a tmux snapshot keeps
 * its own line breaks and scrolls sideways rather than wrapping a second time,
 * with a font sized to fit its widest line. Anything else (headless text, or a
 * reply without a mode) has no terminal width, so it wraps. A refresh keeps the view on the latest output unless the
 * user scrolled up to read.
 *
 * @param {{ text: string, mode?: string }} props - The snapshot and the
 * orchestrator's mode
 * @returns {Markup} The view
 */
const PaneText = ({ text, mode }) => {
  const box = useRef(/** @type {HTMLPreElement | null} */ (null));
  const pinned = useRef(true);
  const terminal = mode === 'tmux';

  useLayoutEffect(() => {
    const view = box.current;
    if (!view) {
      return;
    }

    // Through the CSSOM: the CSP (style-src 'self') blocks style attributes.
    view.style.setProperty('--cols', String(terminalColumns(text)));
    if (pinned.current) {
      view.scrollTop = view.scrollHeight;
    }
  }, [text]);

  /** Follows the end again once the user scrolls back down to it. */
  const onScroll = () => {
    if (box.current) {
      pinned.current = atEnd(box.current);
    }
  };

  return html`<${LogBox}
    label="Orchestrator pane (read-only)"
    text=${text}
    tall=${true}
    terminal=${terminal}
    boxRef=${box}
    onScroll=${onScroll}
  />`;
};

/**
 * A read-only snapshot of an orchestrator's tmux pane, refreshed every few
 * seconds. It shows the conversation without the CLI's input box, status line
 * and hints, unless the full screen is asked for.
 *
 * @param {{ id: string, attach?: { socket: string, session: string } }} props
 * - The orchestrator, and where its tmux session lives
 * @returns {Markup} The card
 */
export const PaneSnapshot = ({ id, attach }) => {
  const [live, setLive] = useState(true);
  const [full, setFull] = useState(false);
  // A ref rather than a dependency, so switching views keeps the text and the
  // switch on screen until the other view arrives.
  const fullRef = useRef(false);
  const pane = useResource(
    signal =>
      api.get(
        `/orchestrators/${encodeURIComponent(id)}/pane?view=${fullRef.current ? 'raw' : 'chat'}`,
        { signal }
      ),
    [id],
    { intervalMs: live ? PANE_REFRESH_MS : undefined }
  );
  /** @param {boolean} value - Whether to show the full screen */
  const showFull = value => {
    fullRef.current = value;
    setFull(value);
    void pane.reload();
  };
  const data = pane.data;
  const text = typeof data === 'string' ? data : (data?.text ?? '');
  /** @type {Markup} */
  let body = null;
  if (pane.loading) {
    body = html`<${Loading} />`;
  } else if (!pane.error) {
    body = html`<${PaneText} text=${text} mode=${data?.mode} />`;
  }

  return html`<${Card}
    title=${`Pane of ${id}`}
    actions=${html`${
        data?.mode === 'tmux'
          ? html`<${CheckField}
              label="Show the full screen"
              checked=${full}
              onChange=${showFull}
            />`
          : null
      }
      <${CheckField}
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
    <p class="muted small pane-note">
      Read-only snapshot. To type into the session, attach from the server:
      <code>vespiary orchestrators attach ${id}</code> (or
      <code
        >${attach ? `tmux -L ${attach.socket} attach -r -t =${attach.session}` : RAW_ATTACH}</code
      >
      to watch without typing).
    </p>
  <//>`;
};
