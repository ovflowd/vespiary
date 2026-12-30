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
import { LIVE_RETRY_MS } from '../../lib/constants.mjs';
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

/** @typedef {{attached?:boolean,rows:TerminalRow[],columns?:number,height?:number,stale?:boolean}} Screen */

/** How long a console may take to show something once it is open. */
const FRAME_TIMEOUT_MS = 10_000;

/**
 * How often a console that worked is asked for again. After the daemon
 * restarts, its orchestrators may not run yet, after a crash for 20 s.
 */
const MAX_FAILURES = 6;

/**
 * @param {string} data - A frame: the lines that changed below those to keep
 * @param {TerminalRow[]} rows - Rows before it
 * @returns {Screen} The screen it makes. Throws for one that does not fit
 */
const nextScreen = (data, rows) => {
  const { lines, columns, height, keep, attached } = JSON.parse(data);
  if (
    !Array.isArray(lines) ||
    !lines.every(line => typeof line === 'string') ||
    !Number.isInteger(keep) ||
    keep < 0 ||
    keep > rows.length ||
    keep + lines.length > 2000
  ) {
    throw new Error('Unexpected console frame');
  }
  return {
    attached: attached === true,
    rows: terminalRows(lines, rows.slice(0, keep)),
    height: Number.isInteger(height) && height > 0 ? height : undefined,
    columns: Number.isInteger(columns) && columns > 0 ? columns : undefined,
  };
};

/**
 * Ask for the console once. A lost connection comes back by itself, beginning
 * with a whole screen.
 * @param {{id:string,size:ConsoleSize}} viewer - Desired console
 * @param {{frame:(data:string)=>void,lost:()=>void,failed:()=>void}} on - Told
 * of each frame, of a lost connection, and when nothing more comes
 * @returns {()=>void} Close it
 */
const watch = ({ id, size }, { frame, lost, failed }) => {
  const source = api.stream(
    `/orchestrators/${encodeURIComponent(id)}/pane/stream?columns=${size.columns}&rows=${size.rows}`
  );
  let blank = false;
  let timeout = setTimeout(failed, FRAME_TIMEOUT_MS);
  source.addEventListener('open', () => {
    blank = true;
    clearTimeout(timeout);
    timeout = setTimeout(failed, FRAME_TIMEOUT_MS);
  });
  source.addEventListener('error', () => {
    clearTimeout(timeout);
    // One that ends before its first screen would only do so again.
    if (blank || source.readyState === EventSource.CLOSED) {
      failed();
    } else {
      lost();
    }
  });
  source.addEventListener('message', event => {
    blank = false;
    clearTimeout(timeout);
    frame(event.data);
  });
  return () => {
    clearTimeout(timeout);
    source.close();
  };
};

/**
 * Follow a console. Its last screen stays, marked as old, until the first frame
 * and while the connection is lost.
 * @param {{id:string,size:ConsoleSize,screen:Screen|null}} viewer - Desired
 * console, and the screen it shows
 * @param {AbortSignal} signal - Visibility or manual pause
 * @param {(screen:Screen)=>void} display - Render a frame
 * @param {()=>void} fallback - Switch to manual snapshots
 */
const follow = (viewer, signal, display, fallback) => {
  let { screen } = viewer;
  let failures = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;
  /** @type {(() => void) | undefined} */
  let close;

  /** Say that the screen is an old one. */
  const lost = () => {
    if (screen) {
      display({ ...screen, stale: true });
    }
  };
  /** Give up when the server cannot stream this console, now or at all. */
  const failed = () => {
    close?.();
    failures += 1;
    if (!screen || failures > MAX_FAILURES) {
      fallback();
    } else {
      lost();
      retry = setTimeout(start, LIVE_RETRY_MS);
    }
  };
  /** @param {string} data - Next frame */
  const frame = data => {
    if (signal.aborted) {
      return;
    }
    try {
      screen = nextScreen(data, screen?.rows ?? []);
    } catch {
      failed();
      return;
    }
    failures = 0;
    display(screen);
  };
  /** Ask for the console, again after a failure. */
  const start = () => {
    close = watch(viewer, { frame, lost, failed });
  };

  signal.addEventListener('abort', () => {
    clearTimeout(retry);
    close?.();
  });
  lost();
  try {
    start();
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
    follow({ id, size, screen }, signal, setScreen, () => setFallback(true));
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
 * @param {Screen|null} screen - What the console shows
 * @returns {"connecting" | "open"} The state the badge shows.
 */
const badgeState = screen => (screen && !screen.stale ? 'open' : 'connecting');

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
    state=${badgeState(screen)}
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
