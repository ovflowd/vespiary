import { useEffect, useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons/copy-value.mjs';
import { IconButton } from '../../components/buttons/icon-button.mjs';
import { LiveBadge } from '../../components/live-badge.mjs';
import { Notice } from '../../components/notice.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { TerminalConsole } from '../../components/terminal-console.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import {
  defaultModel,
  orchestratorDefaults,
} from '../../lib/default-model.mjs';
import { html } from '../../lib/html.mjs';
import { paneLines } from '../../lib/pane-lines.mjs';
import { useProviderModels } from '../../lib/provider-models.mjs';
import { authState } from '../../lib/session.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';
import { terminalColumns, terminalRows } from '../../lib/terminal.mjs';
import { MAIN } from './fleet.mjs';

/** @import { TerminalRow } from '../../lib/terminal.mjs' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { ConsoleSize } from '../../lib/console-size.mjs' */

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

/** @typedef {{attached?:boolean,rows:TerminalRow[],columns?:number,height?:number}} Screen */

/**
 * Start with an independent screen so a reconnect cannot reuse stale rows.
 * @param {{id:string,size:ConsoleSize}} viewer - Desired console
 * @param {AbortSignal} signal - Visibility or manual pause
 * @param {(screen:Screen)=>void} display - Render a frame
 * @param {()=>void} fallback - Switch to manual snapshots
 */
const follow = ({ id, size }, signal, display, fallback) => {
  let rows = /** @type {TerminalRow[]} */ ([]);
  try {
    const source = api.stream(
      `/orchestrators/${encodeURIComponent(id)}/pane/stream?columns=${size.columns}&rows=${size.rows}`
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
        const { lines, columns, height, keep, attached } = JSON.parse(
          event.data
        );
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
          attached: attached === true,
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
 * @param {ConsoleSize|null} size - Measured viewport
 * @returns {{
 * screen: Screen | null;
 * loading: boolean;
 * error: Error | null;
 * visible: boolean;
 * fallback: boolean;
 * refresh: () => void;
 * retry: () => void
 * }} The pane snapshot and controls for refreshing or retrying it
 */
const usePane = (id, active, size) => {
  const [visible, setVisible] = useState(!document.hidden);
  const [fallback, setFallback] = useState(false);
  const [revision, setRevision] = useState(0);
  const [screen, setScreen] = useState(/** @type {Screen|null} */ (null));
  const [error, setError] = useState(/** @type {Error|null} */ (null));
  useEffect(() => {
    /** Track background tabs separately from the reader's pause choice.
     * @returns {void} No value
     */
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  useEffect(() => {
    if (!active || !visible || !size) {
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
    follow({ id, size }, signal, setScreen, () => setFallback(true));
    return () => controller.abort();
  }, [active, visible, id, fallback, revision, size]);
  return {
    screen,
    loading: active && !screen && !error,
    error,
    visible,
    fallback,
    /** Reload the snapshot.
     * @returns {void} No value
     */
    refresh: () => setRevision(n => n + 1),
    /** Try streaming again.
     * @returns {void} No value
     */
    retry: () => setFallback(false),
  };
};

/**
 * @param {any} item - Current orchestrator status
 * @returns {Markup} Compact summary, including prompts that need attention
 */
const stateChip = item => {
  let text = 'Idle';
  let tone = 'ok';
  if (item.enabled === false || ['stopped', 'failed'].includes(item.state)) {
    text = 'Not running';
    tone = 'neutral';
  } else if (
    item.dialog ||
    item.screen ||
    ['needs_login', 'needs_setup', 'nudge pending submit'].includes(item.state)
  ) {
    text = 'Waiting for you';
    tone = 'warn';
  } else if (item.state === 'stale') {
    text = 'Not responding';
    tone = 'warn';
  } else if (item.busy || ['starting', 'working'].includes(item.state)) {
    text = 'Working';
    tone = 'info';
  }
  return html`<${Badge} plain tone=${tone}>${text}<//>`;
};

/**
 * @param {string} id - Orchestrator name
 * @returns {{ open: boolean; toggle: () => void }} Whether the pane is expanded
 * and a handler to toggle it
 */
const useDisclosure = id => {
  const owner = authState.value?.user?.person?.id ?? 'local';
  const key = `vespiary.console.${owner}.${id}`;
  const [open, setOpen] = useState(() => readPreference(key) === 'open');
  /** Keep a temporary full-screen visit separate from the disclosure preference. */
  const toggle = () => {
    setOpen(!open);
    writePreference(key, open ? 'closed' : 'open');
  };
  return { open, toggle };
};

/**
 * @param {{id:string,item:any}} props - Session and its latest doctor report
 * @returns {Markup} The reason recovery is blocked, or null
 */
const RecoveryNotice = ({ id, item }) => {
  if (!item.doctor?.blocked) {
    return null;
  }
  const command =
    id === MAIN
      ? 'vespiary orchestrator attach'
      : `vespiary orchestrators attach ${id}`;
  return html`<${Notice} tone="warn" title="Automatic recovery blocked">
    <p>
      ${item.doctor.blockedReason ?? 'Waiting for a safe prompt'}. Attach to
      inspect the session.
    </p>
    <${CopyValue} value=${command} label="Copy attach command" />
  <//>`;
};

/**
 * @param {{id:string,item:any}} props - Name and status
 * @returns {Markup} The console title, orchestrator ID, and model details
 */
const ConsoleTitle = ({ id, item }) => {
  const known = useProviderModels(item.model ? '' : (item.provider ?? ''));
  const unset = defaultModel(item.provider, known, {
    defaults: orchestratorDefaults(known),
    session: item.session,
  });
  const model = item.model || (item.provider ? unset.label : '');
  return html`<span class="row">Console ${stateChip(item)}</span>
    <span class="muted small console-subtitle"
      >${[id, model].filter(Boolean).join(' · ')}</span
    >`;
};
/**
 * @param {{id:string,item:any}} props - Orchestrator and live status
 * @returns {Markup} Console disclosure
 */
export const PaneSnapshot = ({ id, item }) => {
  const { open, toggle } = useDisclosure(id);
  const title = html`<${ConsoleTitle} id=${id} item=${item} />`;
  const [full, setFull] = useState(false);
  const [paused, setPaused] = useState(false);
  const [size, report] = useState(/** @type {ConsoleSize|null} */ (null));
  const expanded = open || full;
  useEffect(() => {
    if (!expanded) {
      report(null);
    }
  }, [expanded]);
  const { screen, loading, error, visible, fallback, refresh, retry } = usePane(
    id,
    !paused && expanded,
    size
  );
  const actions = html`<${IconButton}
      icon="terminal"
      label="Open console in full screen"
      onClick=${() => setFull(true)}
    />
    <${IconButton}
      icon=${open ? 'collapseConsole' : 'expandModel'}
      label=${open ? 'Collapse console' : 'Expand console'}
      expanded=${open}
      onClick=${toggle}
    /> `;
  const live = html`<${LiveBadge}
    state="open"
    paused=${paused || !visible || fallback}
    toggle=${() => {
      setPaused(!paused);
      if (fallback) {
        setPaused(false);
        retry();
      }
    }}
  />`;
  const notice = html`${fallback && html`<div class="row control-row" data-size="small"><button type="button" class="small" onClick=${refresh}>Refresh</button><button type="button" class="small" onClick=${retry}>Retry live</button></div>`}
    <${PaneError} error=${error} retry=${refresh} />
    ${screen?.attached && html`<p class="muted small">A tmux client is attached and controls the window size.</p>`} `;
  return html`<${Card} class="console-card" title=${title} actions=${actions}>
    <${RecoveryNotice} id=${id} item=${item} />
    ${expanded && html`<${TerminalConsole} name=${id} skeleton=${loading && html`<${SkeletonText} count=${12} />`} rows=${screen?.rows ?? []} columns=${screen?.columns} actions=${live} notice=${notice} full=${full} onFull=${setFull} report=${report} />`}
  <//>`;
};
