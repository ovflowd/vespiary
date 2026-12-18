import { useEffect, useRef, useState } from 'preact/hooks';

import { CheckField } from '../../components/fields.mjs';
import { LogBox } from '../../components/log-box.mjs';
import { Transcript } from '../../components/transcript.mjs';
import { ErrorNotice, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { MAX_LOG_CHARS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { transcriptRows } from '../../lib/transcript.mjs';

/** @import { Entry } from '../../lib/transcript.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/** @typedef {'output' | 'log' | 'setup'} JobFile */

/**
 * @typedef {object} FollowOptions
 * @property {string} jobId - The job
 * @property {JobFile} kind - Which file
 * @property {(chunk: string) => void} onChunk - Receives each new piece of text
 * @property {(streaming: boolean) => void} onStreaming - Told when the stream
 * opens and ends
 * @property {() => void} onResume - Called when the page comes back from the
 * back/forward cache
 */

/**
 * Asks for the last 1000 lines of a job file.
 *
 * @param {JobFile} kind - Which file
 * @param {string} id - The job's encoded id
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<unknown>} The text
 */
const requestTail = (kind, id, signal) => {
  switch (kind) {
    case 'log':
      return api.get(`/jobs/${id}/log?tail=1000`, { signal });
    case 'setup':
      return api.get(`/jobs/${id}/setup?tail=1000`, { signal });
    default:
      return api.get(`/jobs/${id}/output?tail=1000`, { signal });
  }
};

/**
 * Opens the stream of a job file.
 *
 * @param {JobFile} kind - Which file
 * @param {string} id - The job's encoded id
 * @returns {EventSource} The stream
 */
const openStream = (kind, id) => {
  switch (kind) {
    case 'log':
      return api.stream(`/jobs/${id}/log?tail=500&follow=1`);
    case 'setup':
      return api.stream(`/jobs/${id}/setup?tail=500&follow=1`);
    default:
      return api.stream(`/jobs/${id}/output?tail=500&follow=1`);
  }
};

/**
 * Appends text, keeping only the last `MAX_LOG_CHARS` characters.
 *
 * @param {string} current - Text so far
 * @param {string} chunk - New text
 * @returns {string} The joined text, cut from the start
 */
const appendCapped = (current, chunk) => {
  const next = current + chunk;

  return next.length > MAX_LOG_CHARS
    ? next.slice(next.length - MAX_LOG_CHARS)
    : next;
};

/**
 * Fetches the last 1000 lines of a job file once.
 *
 * @param {string} jobId - The job
 * @param {JobFile} kind - Which file
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<string>} The text
 */
const fetchTail = async (jobId, kind, signal) => {
  const result = await requestTail(kind, encodeURIComponent(jobId), signal);

  return typeof result === 'string' ? result : '';
};

/**
 * Follows a job file over SSE. A page in the back/forward cache must not hold a
 * connection, so it closes on `pagehide` and asks to be reopened on `pageshow`.
 *
 * @param {FollowOptions} options - The file and the callbacks
 * @returns {() => void} Stops following
 */
const followTail = ({ jobId, kind, onChunk, onStreaming, onResume }) => {
  const stream = openStream(kind, encodeURIComponent(jobId));
  onStreaming(true);
  stream.addEventListener('chunk', (/** @type {MessageEvent} */ event) => {
    onChunk(JSON.parse(event.data).text ?? '');
  });
  stream.addEventListener('end', () => {
    onStreaming(false);
    stream.close();
  });
  stream.addEventListener('error', () => {
    if (stream.readyState === EventSource.CLOSED) {
      onStreaming(false);
    }
  });
  /** Closes the stream as the page goes into the cache. */
  const hide = () => stream.close();
  /** @param {PageTransitionEvent} event - The page coming back */
  const show = event => {
    if (event.persisted) {
      onResume();
    }
  };
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);

  return () => {
    stream.close();
    window.removeEventListener('pagehide', hide);
    window.removeEventListener('pageshow', show);
  };
};

/**
 * The text of a job file: followed live while the job is active, fetched once
 * otherwise.
 *
 * @param {{ jobId: string, kind: JobFile, provider?: string, active: boolean }} options - The job,
 * which file, and whether the job is active
 * @returns {{ text: string, error: Error | null, streaming: boolean, loaded: boolean, rows?:Entry[] }}
 * What is known so far, and whether a finished job's file has loaded
 */
const useJobFile = ({ jobId, kind, provider, active }) => {
  const [rows, setRows] = useState(
    /** @type {Entry[]|undefined} */ (undefined)
  );
  const [text, setText] = useState('');
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [streaming, setStreaming] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [resumed, setResumed] = useState(0);

  useEffect(() => {
    const feed =
      kind === 'output' && (provider === 'claude' || provider === 'codex')
        ? transcriptRows(provider, active ? MAX_LOG_CHARS : Infinity)
        : undefined;
    setRows(feed ? [] : undefined);
    setText('');
    setError(null);
    setLoaded(false);

    if (active) {
      /** @param {string} chunk - New text from the stream */
      const onChunk = chunk => {
        setText(current => appendCapped(current, chunk));
        if (feed) {
          setRows(feed(chunk));
        }
      };
      /** Reopens the stream after the page came back from the cache. */
      const onResume = () => setResumed(count => count + 1);

      return followTail({
        jobId,
        kind,
        onChunk,
        /**
         * Flush any final line without a newline.
         * @param opened - Whether the stream is open
         */
        onStreaming: opened => {
          setStreaming(opened);
          if (!opened && feed) {
            setRows(feed('', true));
          }
        },
        onResume,
      });
    }

    const controller = new AbortController();
    /** Fetches the file once. */
    const load = async () => {
      try {
        const fetched = await fetchTail(jobId, kind, controller.signal);
        setText(fetched);
        setRows(feed?.(fetched, true));
        setLoaded(true);
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(/** @type {Error} */ (caught));
        }
      }
    };
    void load();

    return () => controller.abort();
  }, [jobId, kind, provider, active, resumed]);

  return { text, error, streaming, loaded, rows };
};

/**
 * What the log view is doing.
 *
 * @param {boolean} streaming - Whether the stream is open
 * @param {boolean} active - Whether the job is active
 * @returns {string} The status line
 */
const statusOf = (streaming, active) => {
  if (streaming) {
    return 'Following live…';
  }

  return active ? 'Connecting…' : 'Last 1000 lines';
};

/** What each job file holds, for its name and its empty state. */
const FILES =
  /** @type {Record<JobFile, { label: string, empty: string }>} */ ({
    output: { label: 'Agent output', empty: 'The agent printed nothing.' },
    log: { label: 'Agent stderr', empty: 'The agent wrote nothing to stderr.' },
    setup: {
      label: 'Setup log',
      empty:
        'No setup log for this run. Older jobs keep their setup output in Stderr.',
    },
  });

/**
 * @typedef {object} LogPanelProps
 * @property {JobFile} kind - Which file
 * @property {Entry[]} [rows] - Parsed agent activity
 * @property {string} text - Its text so far
 * @property {string} status - What the view is doing, such as `Last 1000
 * lines`
 * @property {Error | null} [error] - Why it could not be read
 * @property {boolean} [empty] - The file is known to be empty: say so instead
 * of showing an empty box
 * @property {boolean} [autoscroll] - Keep the view scrolled to the end
 * @property {(on: boolean) => void} [setAutoscroll] - Changes `autoscroll`
 */

/**
 * A job file as text: its status and the autoscroll switch, then the text, or
 * a line saying the file is empty.
 *
 * @param {LogPanelProps} props - The file, its text and state
 * @returns {Markup} The panel's content
 */
export const LogPanel = ({
  kind,
  text,
  rows,
  status,
  error = null,
  empty = false,
  autoscroll = true,
  setAutoscroll = () => {},
}) => {
  const [raw, setRaw] = useState(false);
  const boxRef = useRef(/** @type {HTMLPreElement | null} */ (null));

  useEffect(() => {
    if (autoscroll && boxRef.current) {
      boxRef.current.scrollTop = boxRef.current.scrollHeight;
    }
  }, [text, rows, raw, autoscroll]);

  const file = FILES[kind];
  if (empty && !error) {
    return html`<p class="muted log-empty">${file.empty}</p>`;
  }

  return html`<div class="stack">
    <div class="row between">
      <span class="muted small" role="status">${status}</span>
      ${rows && html`<${CheckField} label="Raw" checked=${raw} onChange=${setRaw} />`}
      <${CheckField}
        label="Keep scrolled to the end"
        checked=${autoscroll}
        onChange=${setAutoscroll}
      />
    </div>
    <${ErrorNotice} error=${error} />
    ${
      rows && !raw
        ? html`<${Transcript} rows=${rows} boxRef=${boxRef} />`
        : html`<${LogBox}
            label=${file.label}
            text=${text}
            empty=${error ? '' : '(empty)'}
            tall=${true}
            boxRef=${boxRef}
          />`
    }
  </div>`;
};

/**
 * Tail of a job file. While the job is active it follows over SSE
 * (`?follow=1`), otherwise it is fetched once.
 *
 * @param {{ jobId: string, kind: JobFile, provider?: string, active: boolean }} props - The job,
 * which file, and whether the job is active
 * @returns {Markup} The log
 */
export const LogView = ({ jobId, kind, provider, active }) => {
  const { text, error, streaming, loaded, rows } = useJobFile({
    jobId,
    provider,
    kind,
    active,
  });
  const [autoscroll, setAutoscroll] = useState(true);
  if (!active && !loaded && !error) {
    return html`<${Loading} />`;
  }

  return html`<${LogPanel}
    rows=${rows}
    kind=${kind}
    text=${text}
    status=${statusOf(streaming, active)}
    error=${error}
    empty=${!active && loaded && !text.trim()}
    autoscroll=${autoscroll}
    setAutoscroll=${setAutoscroll}
  />`;
};
