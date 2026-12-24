import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { CheckField } from '../../components/fields.mjs';
import { LogBox } from '../../components/log-box.mjs';
import { PagingFooter, usePrepend } from '../../components/paging.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { Transcript } from '../../components/transcript.mjs';
import { ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { transcriptRows } from '../../lib/transcript.mjs';

/** @import { Entry } from '../../lib/transcript.mjs' */
/** @import { LiveStream, Markup } from '../../types.d.ts' */

/** @typedef {'output' | 'log' | 'setup'} JobFile */

/**
 * @typedef {object} FollowOptions
 * @property {string} jobId - The job
 * @property {JobFile} kind - Which file
 * @property {(chunk: string,next?:number, unavailable?:boolean) => void} onChunk - Receives each new piece of text
 * @property {(streaming: boolean) => void} onStreaming - Told when the stream
 * opens and ends
 * @property {() => void} onResume - Called when the page comes back from the
 * back/forward cache
 */

/**
 * Reads one contiguous chunk ending at the given byte cursor.
 * @param {JobFile} kind - File
 * @param {string} jobId - Job
 * @param {AbortSignal} signal - Cancellation
 * @param {string} [before] - Exclusive end
 * @returns {Promise<{text:string,next:number,olderUnavailable?:boolean}>} Exact text and cursor
 */
const requestTail = (kind, jobId, signal, before) => {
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
 * @returns
 * What is known so far, and whether a finished job's file has loaded
 */
const useJobFile = ({ jobId, kind, active }) => {
  const [unavailable, setUnavailable] = useState(false);
  const [cursor, setCursor] = useState(/** @type {string|null} */ (null));
  const [text, setText] = useState('');
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [streaming, setStreaming] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [resumed, setResumed] = useState(0);

  useEffect(() => {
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
        /** Reconnects after a cached page is restored. */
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
  }, [jobId, kind, active, resumed]);

  return {
    file: { text, error, streaming, loaded, cursor, unavailable, resumed },
    setUnavailable,
    setText,
    setCursor,
  };
};

/**
 * Holds the scroll anchor while paging back through a live or finished file.
 * @param {{jobId:string,kind:JobFile,active:boolean}} options - Stream identity
 * @returns File and scroll state
 */
const useTranscript = options => {
  const { jobId, kind, active } = options;
  const {
    file: { text, error, streaming, loaded, cursor, unavailable, resumed },
    setUnavailable,
    setText,
    setCursor,
  } = useJobFile(options);
  const box = useRef(/** @type {HTMLPreElement | null} */ (null));
  const [autoscroll, setAutoscroll] = useState(true);
  useEffect(() => setAutoscroll(true), [jobId, kind, active, resumed]);
  const paging = usePrepend(
    box,
    JSON.stringify([jobId, kind, active, resumed]),
    cursor,
    async (before, signal) => {
      const page = await requestTail(kind, jobId, signal, before);
      return {
        count: page.text.split('\n').length - Number(page.text.endsWith('\n')),
        /** Inserts older lines without following the live tail. */ insert:
          () => {
            setUnavailable(Boolean(page.olderUnavailable));
            setCursor(page.next ? String(page.next) : null);
            setText(current => page.text + current);
          },
      };
    }
  );
  return {
    text,
    error,
    streaming,
    loaded,
    unavailable,
    paging,
    box,
    autoscroll,
    setAutoscroll,
  };
};

/**
 * Parse only appended stream data. Prepending an older page changes the
 * first record, so replay the combined text in order.
 * @param {string|undefined} provider - Agent format
 * @param {string} text - Loaded pages and live output
 * @param {boolean} final - Flush an unterminated record
 * @returns {Entry[]|undefined} Parsed rows for supported agents
 */
const useTranscriptRows = (provider, text, final) => {
  const cache = useRef(
    /** @type {{provider:string,text:string,feed:ReturnType<typeof transcriptRows>,final:boolean}|null} */ (
      null
    )
  );
  if (provider !== 'claude' && provider !== 'codex') {
    cache.current = null;
    return undefined;
  }
  const last = cache.current;
  if (
    !last ||
    last.provider !== provider ||
    last.final ||
    !text.startsWith(last.text)
  ) {
    cache.current = {
      provider,
      text: '',
      feed: transcriptRows(provider),
      final: false,
    };
  }
  const state = cache.current;
  if (!state) {
    return undefined;
  }
  const rows = state.feed(text.slice(state.text.length), final);
  state.text = text;
  state.final = final;
  return rows;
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

  return active ? 'Connecting…' : 'Finished';
};

/** Each job file's name, and what it says while or when it is empty. */
const FILES =
  /** @type {Record<JobFile, { label: string, none: string, empty: string }>} */ ({
    output: {
      label: 'Agent output',
      none: 'No output yet.',
      empty: 'No output.',
    },
    log: {
      label: 'Agent stderr',
      none: 'Nothing on stderr yet.',
      empty: 'The agent wrote nothing to stderr.',
    },
    setup: {
      label: 'Setup log',
      none: 'No setup output yet.',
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
 * @property {boolean} [literal] - Show output as plain text
 * @property {boolean} [live] - More text can come
 * @property {Error | null} [error] - Why it could not be read
 * @property {boolean} [empty] - The file is known to be empty: say so instead
 * of showing an empty box
 * @property {{current:HTMLPreElement|null}} [boxRef] - Scroll container
 * @property {Markup} [header] - Older lines
 * @property {boolean} [autoscroll] - Keep the view scrolled to the end
 * @property {(on: boolean) => void} [setAutoscroll] - Changes `autoscroll`
 */

/**
 * @param {{current:HTMLElement|null}} boxRef - Transcript or raw log
 * @param {boolean} raw - Switching views replaces the scroll container
 * @param {Required<Pick<LogPanelProps,'text'|'autoscroll'|'setAutoscroll'>> & Pick<LogPanelProps,'header'>} options - Follow state
 */
const useAutoScroll = (
  boxRef,
  raw,
  { text, autoscroll, setAutoscroll, header }
) => {
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!element || !text) {
      return;
    }
    if (autoscroll) {
      element.scrollTop = element.scrollHeight;
    }
    let previous = element.scrollTop;
    /** Loading older lines moves the anchor down. Only upward scrolling pauses following. */
    const scroll = () => {
      if (
        element.scrollTop < previous &&
        element.scrollTop + element.clientHeight < element.scrollHeight - 1
      ) {
        setAutoscroll(false);
      }
      previous = element.scrollTop;
    };
    element.addEventListener('scroll', scroll);
    return () => element.removeEventListener('scroll', scroll);
  }, [text, autoscroll, raw, header]);
};

/**
 * What a panel says instead of its text.
 *
 * @param {Pick<LogPanelProps, 'kind' | 'text' | 'rows' | 'status' | 'live' | 'empty' | 'error'>} props
 * - The panel's state
 * @returns {string | null} The sentence, or null when there is something to show
 */
const missingText = ({ kind, text, rows, status, live, empty, error }) => {
  if (error) {
    return null;
  }
  if (empty) {
    return FILES[kind].empty;
  }

  // A running agent's first records are no activity yet.
  const silent = rows ? !rows.length : !text.trim();

  return live && silent ? `${status} ${FILES[kind].none}` : null;
};

/**
 * How the text shows: as it is or parsed, and whether it follows the end. Only
 * what applies is offered.
 *
 * @param {{ parsed: boolean, raw: boolean, setRaw: (on: boolean) => void, live: boolean, autoscroll: boolean, setAutoscroll: (on: boolean) => void }}
 * props - What applies and what is on
 * @returns {Markup} The switches
 */
const Switches = ({ parsed, raw, setRaw, live, autoscroll, setAutoscroll }) =>
  html`<div class="row log-switches">
    ${parsed && html`<${CheckField} label="Raw" checked=${raw} onChange=${setRaw} />`}
    ${live && html`<${CheckField} label="Keep scrolled to the end" checked=${autoscroll} onChange=${setAutoscroll} />`}
  </div>`;

/**
 * A job file as text: its status and switches, then the text, or a line saying
 * that there is none (yet). Output in a format the agent's parser does not know
 * shows as it is.
 *
 * @param {LogPanelProps} props - The file, its text and state
 * @returns {Markup} The panel's content
 */
export const LogPanel = ({
  kind,
  text,
  rows,
  status,
  live = true,
  error = null,
  empty = false,
  autoscroll = true,
  setAutoscroll = () => {},
  header,
  boxRef: externalRef,
  literal = false,
}) => {
  const [wanted, setRaw] = useState(false);
  const parsed = Boolean(rows?.length);
  const raw = wanted || !parsed;
  const localRef = useRef(/** @type {HTMLPreElement | null} */ (null));
  const boxRef = externalRef ?? localRef;
  useAutoScroll(boxRef, raw, { text, autoscroll, setAutoscroll, header });
  const missing = missingText({ kind, text, rows, status, live, empty, error });
  if (missing) {
    return html`<p class="muted log-empty" role="status">${missing}</p>`;
  }

  return html`<div class="stack">
    <div class="row between">
      <span class="muted small" role="status">${status}</span>
      <${Switches}
        ...${{ parsed, raw: wanted, setRaw, live, autoscroll, setAutoscroll }}
      />
    </div>
    <${ErrorNotice} error=${error} />
    ${
      !raw
        ? html`<${Transcript} rows=${rows} header=${header} boxRef=${boxRef} />`
        : html`<${LogBox}
            literal=${literal}
            references=${kind === 'output'}
            label=${FILES[kind].label}
            text=${text}
            empty=${error ? '' : '(empty)'}
            header=${header}
            tall=${true}
            boxRef=${boxRef}
          />`
    }
  </div>`;
};

/**
 * Tail of a job file. While the job is active it is followed live
 * (`?follow=1`), otherwise it is fetched once.
 *
 * @param {{ jobId: string, kind: JobFile, provider?: string, active: boolean, gateEvidence?: string }} props - The job,
 * which file, and whether the job is active
 * @returns {Markup} The log
 */
export const LogView = ({ jobId, kind, provider, active, gateEvidence }) => {
  const {
    text,
    error,
    streaming,
    loaded,
    unavailable,
    paging,
    box,
    autoscroll,
    setAutoscroll,
  } = useTranscript({ jobId, kind, active });
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => setReady(Boolean(box.current && text)), [text]);
  const visibleText = text || gateEvidence || '';
  const rows = useTranscriptRows(
    kind === 'output' && !gateEvidence ? provider : undefined,
    text,
    !active || !streaming
  );
  if (!active && !loaded && !error) {
    return html`<${SkeletonText} />`;
  }

  return html`<${LogPanel}
    rows=${rows}
    kind=${kind}
    text=${visibleText}
    literal=${Boolean(gateEvidence)}
    live=${active}
    status=${unavailable ? 'Older pages unavailable on this satellite.' : statusOf(streaming, active)}
    error=${error}
    empty=${!unavailable && !active && loaded && !visibleText.trim()}
    autoscroll=${autoscroll}
    setAutoscroll=${setAutoscroll}
    header=${ready && text ? html`<${PagingFooter} up paging=${paging} />` : null}
    boxRef=${box}
  />`;
};
