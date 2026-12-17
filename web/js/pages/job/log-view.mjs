import { useEffect, useRef, useState } from 'preact/hooks';

import { CheckField } from '../../components/fields.mjs';
import { LogBox } from '../../components/log-box.mjs';
import { ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { MAX_LOG_CHARS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {'output' | 'log'} JobFile */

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
  const id = encodeURIComponent(jobId);
  const request =
    kind === 'output'
      ? api.get(`/jobs/${id}/output?tail=1000`, { signal })
      : api.get(`/jobs/${id}/log?tail=1000`, { signal });
  const result = await request;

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
  const id = encodeURIComponent(jobId);
  const stream =
    kind === 'output'
      ? api.stream(`/jobs/${id}/output?tail=500&follow=1`)
      : api.stream(`/jobs/${id}/log?tail=500&follow=1`);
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
 * @param {{ jobId: string, kind: JobFile, active: boolean }} options - The job,
 * which file, and whether the job is active
 * @returns {{ text: string, error: Error | null, streaming: boolean }} What is
 * known so far
 */
const useJobFile = ({ jobId, kind, active }) => {
  const [text, setText] = useState('');
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [streaming, setStreaming] = useState(false);
  const [resumed, setResumed] = useState(0);

  useEffect(() => {
    setText('');
    setError(null);

    if (active) {
      /** @param {string} chunk - New text from the stream */
      const onChunk = chunk => setText(current => appendCapped(current, chunk));
      /** Reopens the stream after the page came back from the cache. */
      const onResume = () => setResumed(count => count + 1);

      return followTail({
        jobId,
        kind,
        onChunk,
        onStreaming: setStreaming,
        onResume,
      });
    }

    const controller = new AbortController();
    /** Fetches the file once. */
    const load = async () => {
      try {
        const loaded = await fetchTail(jobId, kind, controller.signal);
        setText(loaded);
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(/** @type {Error} */ (caught));
        }
      }
    };
    void load();

    return () => controller.abort();
  }, [jobId, kind, active, resumed]);

  return { text, error, streaming };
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

/**
 * Tail of a job file. While the job is active it follows over SSE
 * (`?follow=1`), otherwise it is fetched once.
 *
 * @param {{ jobId: string, kind: JobFile, active: boolean }} props - The job,
 * which file, and whether the job is active
 * @returns {Markup} The log
 */
export const LogView = ({ jobId, kind, active }) => {
  const { text, error, streaming } = useJobFile({ jobId, kind, active });
  const [autoscroll, setAutoscroll] = useState(true);
  const box = useRef(/** @type {HTMLPreElement | null} */ (null));

  useEffect(() => {
    if (autoscroll && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [text, autoscroll]);

  return html`<div class="stack">
    <div class="row between">
      <span class="muted small" role="status"
        >${statusOf(streaming, active)}</span
      >
      <${CheckField}
        label="Keep scrolled to the end"
        checked=${autoscroll}
        onChange=${setAutoscroll}
      />
    </div>
    <${ErrorNotice} error=${error} />
    <${LogBox}
      label=${kind === 'output' ? 'Agent output' : 'Agent stderr'}
      text=${text}
      empty=${error ? '' : '(empty)'}
      tall=${true}
      boxRef=${box}
    />
  </div>`;
};
