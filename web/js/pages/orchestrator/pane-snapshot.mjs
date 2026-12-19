import { useEffect, useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { TerminalConsole } from '../../components/terminal-console.mjs';
import { Card, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { paneLines } from '../../lib/pane-lines.mjs';
import { terminalColumns, terminalRows } from '../../lib/terminal.mjs';

/** @import { TerminalRow } from '../../lib/terminal.mjs' */
/** @import { Markup } from '../../types.d.ts' */

const RAW_ATTACH = 'tmux -L vespiary attach -r -t =vespiary-orchestrator';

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

/** @typedef {{rows:TerminalRow[],columns?:number,height?:number}} Screen */

/**
 * Start with an independent screen so a reconnect cannot reuse stale rows.
 * @param {string} id - Orchestrator id
 * @param {AbortSignal} signal - Visibility or manual pause
 * @param {(screen:Screen)=>void} display - Render a frame
 * @param {()=>void} fallback - Switch to manual snapshots
 */
const follow = (id, signal, display, fallback) => {
  let rows = /** @type {TerminalRow[]} */ ([]);
  try {
    const source = api.stream(
      `/orchestrators/${encodeURIComponent(id)}/pane/stream`
    );
    /** Stop automatic reconnects when the server lacks streaming support. */
    const failed = () => {
      if (signal.aborted) {
        return;
      }
      source.close();
      fallback();
    };
    const timeout = setTimeout(failed, 10000);
    source.addEventListener('error', failed);
    source.addEventListener('message', event => {
      if (signal.aborted) {
        return;
      }
      clearTimeout(timeout);
      try {
        const { lines, columns, height, keep } = JSON.parse(event.data);
        if (
          !Array.isArray(lines) ||
          !lines.every(line => typeof line === 'string') ||
          !Number.isInteger(keep) ||
          keep < 0 ||
          keep > rows.length ||
          keep + lines.length > 2000
        ) {
          failed();
          return;
        }
        rows = terminalRows(lines, rows.slice(0, keep));
        display({
          rows,
          height: Number.isInteger(height) && height > 0 ? height : undefined,
          columns:
            Number.isInteger(columns) && columns > 0 ? columns : undefined,
        });
      } catch {
        failed();
      }
    });
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      source.close();
    });
  } catch {
    fallback();
  }
};

/**
 * Close the source before switching to snapshots. Never let a stale request
 * replace a newer frame after switching tabs or resuming.
 * @param {string} id - Orchestrator id
 * @param {boolean} active - Expanded and following
 */
const usePane = (id, active) => {
  const [visible, setVisible] = useState(!document.hidden);
  const [fallback, setFallback] = useState(false);
  const [revision, setRevision] = useState(0);
  const [screen, setScreen] = useState(/** @type {Screen|null} */ (null));
  const [error, setError] = useState(/** @type {Error|null} */ (null));
  useEffect(() => {
    /** Track background tabs separately from the reader's pause choice. */
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  useEffect(() => {
    if (!active || !visible) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setError(null);
    if (fallback) {
      /** Fetch once per manual refresh on servers without a pane stream. */
      const snapshot = async () => {
        try {
          const data = await api.get(
            `/orchestrators/${encodeURIComponent(id)}/pane?lines=2000`,
            { signal }
          );
          if (signal.aborted) {
            return;
          }
          const text = typeof data === 'string' ? data : data.text;
          const lines = paneLines(text);
          setScreen({
            rows: terminalRows(lines),
            height: data.height,
            columns:
              data.mode === 'tmux'
                ? (data.columns ?? terminalColumns(lines.join('\n')))
                : undefined,
          });
        } catch (reason) {
          if (!signal.aborted) {
            setError(/** @type {Error} */ (reason));
          }
        }
      };
      void snapshot();
      return () => controller.abort();
    }
    follow(id, signal, setScreen, () => setFallback(true));
    return () => controller.abort();
  }, [active, visible, id, fallback, revision]);
  return {
    screen,
    error,
    visible,
    fallback,
    /** Reload the snapshot. */
    refresh: () => setRevision(n => n + 1),
    /** Try streaming again. */
    retry: () => setFallback(false),
  };
};

/**
 * One owner's live view. A new id starts with an empty local history.
 * @param {{ id: string, attach?: { socket: string, session: string } }} props - Session and attach target
 * @returns {Markup} Console card
 */
export const PaneSnapshot = ({ id, attach }) => {
  const [paused, setPaused] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const { screen, error, visible, fallback, refresh, retry } = usePane(
    id,
    !paused && !collapsed
  );
  const status = screen ? 'Following live' : 'Connecting…';
  const actions = html`<span class="small"
      >${paused || !visible || fallback ? 'Paused' : status}</span
    >
    ${
      fallback
        ? html`<button type="button" class="small" onClick=${refresh}>
              Refresh
            </button>
            <button type="button" class="small" onClick=${retry}>
              Retry live
            </button>`
        : html`<button
            type="button"
            class="small"
            onClick=${() => setPaused(!paused)}
          >
            ${paused ? 'Resume' : 'Pause'}
          </button>`
    }`;
  return html`<${Card}
    title=${`Pane of ${id}`}
    actions=${html`<${CliCommands} label="Console commands" hint="Read-only. On the server, use the first command to type into the session or the second to watch." commands=${[`vespiary orchestrators attach ${id}`, attach ? `tmux -L ${attach.socket} attach -r -t =${attach.session}` : RAW_ATTACH]} /><button type="button" class="small" aria-expanded=${!collapsed} onClick=${() => setCollapsed(!collapsed)}>${collapsed ? 'Expand pane' : 'Collapse pane'}</button>`}
  >
    ${
      !collapsed &&
      html`<${PaneError} error=${error} retry=${refresh} />
        ${screen ? html`<${TerminalConsole} ...${screen} actions=${actions} />` : html`<div class="row">${actions}${!error && !paused && html`<${Loading} />`}</div>`} `
    }
  <//>`;
};
