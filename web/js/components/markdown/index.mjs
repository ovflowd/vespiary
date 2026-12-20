import { h } from 'preact';
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';

import { classes, html } from '../../lib/html.mjs';
import { recallMarkdown, rememberMarkdown } from './cache.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from './limits.mjs';
import { parseMarkdown } from './parse.mjs';
import { renderNodes } from './render.mjs';

/** @import { MarkdownProps, Node } from './types.d.ts' */

/**
 * Defers off-screen articles until they approach the viewport.
 * @param {boolean} lazy - Whether to defer the first render
 * @returns {{ref: import('preact').RefObject<HTMLElement | null>, ready: boolean}} Root and render state
 */
const useVisible = lazy => {
  const ref = useRef(/** @type {HTMLElement | null} */ (null));
  const [visible, setVisible] = useState(false);
  const ready = !lazy || visible || typeof IntersectionObserver === 'undefined';
  useEffect(() => {
    if (ready || !ref.current) {
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ready]);
  return { ref, ready };
};

/**
 * Parses larger documents inside a same-origin worker and discards stale work
 * when a new streaming revision arrives.
 * @param {string} source - Bounded Markdown
 * @param {'inline' | 'block'} mode - Parser mode
 * @returns {{nodes: Node[], pending: boolean, failed?: boolean}} Display state
 */
const useParsed = (source, mode) => {
  const cached = useMemo(() => recallMarkdown(source, mode), [source, mode]);
  const background =
    !cached &&
    source.length > MARKDOWN_LIMITS.workerThreshold &&
    typeof Worker !== 'undefined';
  const [parsed, setParsed] = useState(
    /** @type {{ source: string, mode: string, nodes: Node[], failed?: boolean } | null} */ (
      null
    )
  );
  const synchronous = useMemo(
    () => cached ?? (background ? [] : parseMarkdown(source, mode)),
    [source, mode, background, cached]
  );
  useEffect(() => {
    if (!background) {
      return;
    }
    /** @type {Worker | undefined} */
    let worker;
    /** Reports termination without redoing large work on the main thread. */
    const fail = () => {
      clearTimeout(timeout);
      worker?.terminate();
      setParsed({ source, mode, nodes: [], failed: true });
    };
    const timeout = setTimeout(fail, MARKDOWN_LIMITS.workerTimeoutMs);
    try {
      worker = new Worker(new URL('./worker.mjs', import.meta.url), {
        type: 'module',
      });
      worker.addEventListener(
        'message',
        event => {
          clearTimeout(timeout);
          worker?.terminate();
          rememberMarkdown(source, mode, event.data);
          setParsed({ source, mode, nodes: event.data });
        },
        { once: true }
      );
      worker.addEventListener('error', fail, { once: true });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      worker.postMessage({ source, mode });
    } catch {
      fail();
    }
    return () => {
      clearTimeout(timeout);
      worker?.terminate();
    };
  }, [source, mode, background]);
  return background
    ? {
        nodes: parsed?.mode === mode ? parsed.nodes : [],
        pending: parsed?.source !== source || parsed?.mode !== mode,
        failed: parsed?.source === source && parsed.failed,
      }
    : { nodes: synchronous, pending: false };
};

/**
 * Reads a route-safe link to a heading within this document.
 * @param {string} prefix - Current document namespace
 * @param {number} count - Rendered block count
 */
const useSectionLink = (prefix, count) => {
  useEffect(() => {
    if (!count) {
      return;
    }
    const hash = window.location.hash;
    const target = new URLSearchParams(hash.split('?')[1]).get('md');
    if (target?.startsWith(`${prefix}-`)) {
      document.getElementById(target)?.scrollIntoView();
    }
  }, [prefix, count]);
};

/**
 * Batches character and block growth independently.
 * @param {string} source - Current document revision
 * @param {number} [maxLength] - Surface cap
 * @returns {any} Current preview budget
 */
const useBudget = (source, maxLength) => {
  const [limit, setLimit] = useState(
    /** @type {number} */ (MARKDOWN_LIMITS.initialChars)
  );
  const [blocks, setBlocks] = useState(
    /** @type {number} */ (MARKDOWN_LIMITS.initialBlocks)
  );
  const hard = boundMarkdown(source, maxLength);
  const shown = boundMarkdown(hard.source, limit);
  /** @param {number} count - Parsed block count */
  const reveal = count => {
    if (count > blocks) {
      setBlocks(blocks + MARKDOWN_LIMITS.initialBlocks);
    } else {
      setLimit(limit + MARKDOWN_LIMITS.initialChars);
    }
  };
  return { shown, hard, blocks, reveal };
};

/**
 * Shows loading, expansion, or a terminal preview limit.
 * @param {{pending: boolean, empty: boolean, more: boolean, ready: boolean, truncated: boolean, reveal: () => void}} state - Preview state
 * @returns {import('../../types.d.ts').Markup} The applicable control
 */
const markdownControls = ({
  pending,
  empty,
  more,
  ready,
  truncated,
  reveal,
}) => {
  if (pending && empty) {
    return html`<span class="muted">Rendering Markdown…</span>`;
  }
  if (more && ready && !pending) {
    return html`<button type="button" class="small md-more" onClick=${reveal}>
      Show more
    </button>`;
  }
  return truncated && !more
    ? html`<span class="muted md-limit">Markdown preview limit reached.</span>`
    : null;
};

/**
 * Renders bounded Markdown as dashboard elements with progressively revealed blocks.
 * @param {MarkdownProps} props - Source and per-surface display behavior
 * @returns {import('../../types.d.ts').Markup} Safe rich text
 */
export const Markdown = props => {
  const {
    source = '',
    mode = 'block',
    variant = 'full',
    maxLength,
    lazy = false,
  } = props;
  const generated = useId();
  const prefix = `md-${props.anchorPrefix ?? generated}`;
  const { ref, ready } = useVisible(lazy);
  const { shown, hard, blocks, reveal } = useBudget(source ?? '', maxLength);
  const { nodes, pending, failed } = useParsed(ready ? shown.source : '', mode);
  const slice = nodes.slice(0, blocks);
  useSectionLink(prefix, slice.length);
  const body = useMemo(
    () =>
      renderNodes(slice, {
        props: pending ? { ...props, onTaskToggle: undefined } : props,
        prefix,
        headings: new Map(),
        firstHeading: 3,
      }),
    [nodes, blocks, pending, props, prefix]
  );
  const more = nodes.length > blocks || shown.truncated;
  const controls = markdownControls({
    pending,
    empty: nodes.length === 0,
    more,
    ready,
    truncated: hard.truncated,
    reveal: reveal.bind(null, nodes.length),
  });
  return h(
    mode === 'inline' ? 'span' : 'div',
    {
      ref,
      class: classes('markdown', `md-${variant}`, props.class),
      'aria-busy': pending || undefined,
    },
    failed ? shown.source : body,
    controls
  );
};
