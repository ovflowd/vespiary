import { useEffect, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';

/** @import { Dispatch, StateUpdater } from 'preact/hooks' */

/** @import { FollowOptions, JobFile, JobFileOptions } from './file-types.d.ts' */
/** @import { LiveStream } from '../../types.d.ts' */

/**
 * Reads one contiguous chunk ending at the given byte cursor.
 * @param {JobFile} kind - File
 * @param {string} jobId - Job
 * @param {AbortSignal} signal - Cancellation
 * @param {string} [before] - Exclusive end
 * @returns {Promise<{text:string,next:number,olderUnavailable?:boolean}>} Exact text and cursor
 */
export const requestTail = (kind, jobId, signal, before) => {
  const id = encodeURIComponent(jobId);
  const params = new URLSearchParams({
    tail: '1000',
    paged: '1',
    ...(before && { before }),
  });
  if (kind === 'log') {
    return api.get(`/jobs/${id}/log?${params}`, { signal });
  }
  if (kind === 'setup') {
    return api.get(`/jobs/${id}/setup?${params}`, { signal });
  }
  return api.get(`/jobs/${id}/output?${params}`, { signal });
};

/**
 * Opens the stream of a job file.
 *
 * @param {JobFile} kind - Which file
 * @param {string} id - The job's encoded id
 * @returns {LiveStream} The stream
 */
const openStream = (kind, id) => {
  switch (kind) {
    case 'log':
      return api.stream(`/jobs/${id}/log?tail=500&follow=1&paged=1`);
    case 'setup':
      return api.stream(`/jobs/${id}/setup?tail=500&follow=1&paged=1`);
    default:
      return api.stream(`/jobs/${id}/output?tail=500&follow=1&paged=1`);
  }
};

/**
 * Follows a job file. A page in the back/forward cache must not hold a
 * connection, so it closes on `pagehide` and asks to be reopened on `pageshow`.
 *
 * @param {FollowOptions} options - The file and the callbacks
 * @returns {() => void} Stops following
 */
const followTail = ({ jobId, kind, onChunk, onStreaming, onResume }) => {
  const stream = openStream(kind, encodeURIComponent(jobId));
  onStreaming(true);
  stream.addEventListener('chunk', (/** @type {MessageEvent} */ event) => {
    const chunk = JSON.parse(event.data);
    onChunk(chunk.text ?? '', chunk.next, chunk.olderUnavailable);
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
  /** Closes the stream as the page goes into the cache.
   * @returns {void} No value
   */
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
 * Returns what is known so far, and whether a finished job's file has loaded.
 *
 * @param {JobFileOptions} options - The job, file and whether the job is active
 * @returns {{
 * file: { text: string; error: Error | null; streaming: boolean; loaded:
 * boolean; cursor: string | null; unavailable: boolean; resumed: number };
 * setUnavailable: Dispatch<StateUpdater<boolean>>;
 * setText: Dispatch<StateUpdater<string>>;
 * setCursor: Dispatch<StateUpdater<string | null>>
 * }} File contents and stream status with setters for cached state
 */
export const useJobFile = ({ jobId, kind, active }) => {
  const [unavailable, setUnavailable] = useState(false);
  const [cursor, setCursor] = useState(/** @type {string|null} */ (null));
  const [text, setText] = useState('');
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [streaming, setStreaming] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [resumed, setResumed] = useState(0);

  /** Follows an active file or loads one snapshot, restarting on resume.
   * @returns {() => void} A function that stops the active file subscription
   */
  const followJobFile = () => {
    setText('');
    setCursor(null);
    setUnavailable(false);

    setError(null);
    setLoaded(false);

    if (active) {
      /**
       * @param {string} chunk - New text from the stream
       * @param {number} [next] - Initial byte cursor
       * @param {boolean} [legacy] - Satellite lacks paging
       */
      const onChunk = (chunk, next, legacy = false) => {
        if (next !== undefined) {
          setUnavailable(legacy);
          setCursor(next ? String(next) : null);
          setText(chunk);
        } else {
          setText(current => current + chunk);
        }
      };
      return followTail({
        jobId,
        kind,
        onChunk,
        onStreaming: setStreaming,
        /** Reconnects after a cached page is restored.
         * @returns {void} No value
         */
        onResume: () => setResumed(count => count + 1),
      });
    }

    const controller = new AbortController();
    /** Fetches the file once. */
    const load = async () => {
      try {
        const fetched = await requestTail(kind, jobId, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setUnavailable(Boolean(fetched.olderUnavailable));
        setCursor(fetched.next ? String(fetched.next) : null);
        setText(fetched.text);
        setLoaded(true);
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(/** @type {Error} */ (caught));
        }
      }
    };
    void load();

    return () => controller.abort();
  };
  useEffect(followJobFile, [jobId, kind, active, resumed]);

  return {
    file: { text, error, streaming, loaded, cursor, unavailable, resumed },
    setUnavailable,
    setText,
    setCursor,
  };
};
