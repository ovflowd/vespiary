import { h } from 'preact';
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';

import { classes, html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { useFirstIntersection } from '../use-first-intersection.mjs';
import { recallMarkdown, rememberMarkdown } from './cache.mjs';
import { headingTarget } from './heading-links.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from './limits.mjs';
import { parseMarkdown } from './parse.mjs';
import { findHeading, renderNodes } from './render.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RefObject } from 'preact' */
/** @import { MarkdownProps, Node } from './types.d.ts' */

/**
 * Defers off-screen articles until they approach the viewport.
 * @param {boolean} lazy - Whether to defer the first render
 * @returns {{ref: RefObject<HTMLElement | null>, ready: boolean}} Root and render state
 */
const useVisible = lazy => {
  const ref = useRef(/** @type {HTMLElement | null} */ (null));
  const [visible, setVisible] = useState(false);
  const ready = !lazy || visible || typeof IntersectionObserver === 'undefined';
  useFirstIntersection(ref, !ready, setVisible, '250px');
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
 * Resolves a legacy link against the first preview, where it was copied, before
 * the full document. A reference definition beyond that preview can change a
 * heading's text and so its legacy slug.
 * @param {string} source - Markdown within the hard character cap
 * @param {'inline' | 'block'} mode - Parser mode
 * @param {string} prefix - Document namespace
 * @param {ReturnType<typeof headingTarget>} target - Requested heading
 * @returns {{ pending: boolean, target: ReturnType<typeof headingTarget> }} The target to resolve in the full document
 */
const useLegacyPreview = (source, mode, prefix, target) => {
  const preview = boundMarkdown(source, MARKDOWN_LIMITS.initialChars).source;
  const lookup = target?.legacy && preview !== source ? preview : '';
  const { nodes, pending } = useParsed(lookup, mode);
  return useMemo(() => {
    const found =
      target && lookup && !pending ? findHeading(nodes, prefix, target) : null;
    return {
      pending: Boolean(lookup) && pending,
      target: found ? { id: found.id, legacy: false } : target,
    };
  }, [lookup, nodes, pending, prefix, target]);
};

/**
 * Opens any collapsed details around the rendered heading before scrolling.
 * @param {RefObject<HTMLElement | null>} ref - Markdown root
 * @param {ReturnType<typeof findHeading>} section - Resolved heading and block
 */
const useSectionLink = (ref, section) => {
  useEffect(() => {
    if (!section) {
      return;
    }
    const heading = document.getElementById(section.id);
    if (!heading || !ref.current?.contains(heading)) {
      return;
    }
    for (
      let details = heading.closest('details');
      details;
      details = details.parentElement?.closest('details') ?? null
    ) {
      details.open = true;
    }
    heading.scrollIntoView();
  }, [ref, section]);
};

/**
 * Batches character and block growth independently.
 * @param {string} source - Current document revision
 * @param {number | undefined} maxLength - Surface cap
 * @param {boolean} fullSource - Show the whole source without a character batch
 * @returns {{ shown: { source: string; truncated: boolean }; hard: { source: string; truncated: boolean }; blocks: number; reveal: (count: number, visibleBlocks: number) => void }} The shown, hard, blocks and reveal.
 */
const useBudget = (source, maxLength, fullSource) => {
  const [limit, setLimit] = useState(
    /** @type {number} */ (MARKDOWN_LIMITS.initialChars)
  );
  const [blocks, setBlocks] = useState(
    /** @type {number} */ (MARKDOWN_LIMITS.initialBlocks)
  );
  const hard = boundMarkdown(source, maxLength);
  const shown = fullSource
    ? { source: hard.source, truncated: false }
    : boundMarkdown(hard.source, limit);
  /**
   * Continues expansion from the current visible slice.
   * @param {number} count - Parsed block count
   * @param {number} visibleBlocks - Current block budget
   */
  const reveal = (count, visibleBlocks) => {
    if (count > visibleBlocks) {
      setBlocks(visibleBlocks + MARKDOWN_LIMITS.initialBlocks);
    } else {
      setLimit(limit + MARKDOWN_LIMITS.initialChars);
    }
  };
  return { shown, hard, blocks, reveal };
};

/**
 * Shows loading, expansion, or a terminal preview limit.
 * @param {{pending: boolean, empty: boolean, more: boolean, ready: boolean, truncated: boolean, reveal: () => void}} state - Preview state
 * @returns {Markup} The applicable control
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
 * Parses the bounded document and reveals the blocks a heading link needs.
 * @param {MarkdownProps} props - Source and per-surface display behavior
 * @param {string} anchorPrefix - Stable or generated document namespace
 * @param {string} prefix - Element ID namespace
 * @returns {{ ref: RefObject<HTMLElement | null>; ready: boolean; shown: { source: string; truncated: boolean }; hard: { source: string; truncated: boolean }; nodes: Node[]; pending: boolean; failed: boolean | undefined; rendered: boolean; visibleBlocks: number; reveal: (count: number, visibleBlocks: number) => void }} The ref, ready, shown and hard.
 */
const useDocument = (props, anchorPrefix, prefix) => {
  const { source = '', mode = 'block', maxLength, lazy = false } = props;
  const { query } = location.value;
  const target = useMemo(
    () => headingTarget(query, anchorPrefix),
    [query, anchorPrefix]
  );
  const { ref, ready } = useVisible(lazy && !target);
  const { shown, hard, blocks, reveal } = useBudget(
    source ?? '',
    maxLength,
    Boolean(target || props.allBlocks)
  );
  const { nodes, pending, failed } = useParsed(ready ? shown.source : '', mode);
  const legacy = useLegacyPreview(
    ready ? hard.source : '',
    mode,
    prefix,
    target
  );
  const section = useMemo(
    () =>
      legacy.target && !pending && !legacy.pending
        ? findHeading(nodes, prefix, legacy.target)
        : null,
    [nodes, pending, prefix, legacy]
  );
  const visibleBlocks = props.allBlocks
    ? nodes.length
    : Math.max(blocks, (section?.block ?? -1) + 1);
  useSectionLink(ref, section);
  return {
    ref,
    ready,
    shown,
    hard,
    nodes,
    pending,
    failed,
    rendered: ready && !pending && !legacy.pending && !failed,
    visibleBlocks,
    reveal,
  };
};

/**
 * Renders bounded Markdown as dashboard elements with progressively revealed blocks.
 * @param {MarkdownProps} props - Source and per-surface display behavior
 * @returns {Markup} Safe rich text
 */
export const Markdown = props => {
  const { variant = 'full', mode = 'block' } = props;
  const generated = useId();
  const anchorPrefix = props.anchorPrefix ?? generated;
  const prefix = `md-${anchorPrefix}`;
  const {
    ref,
    ready,
    shown,
    hard,
    nodes,
    pending,
    failed,
    rendered,
    visibleBlocks,
    reveal,
  } = useDocument(props, anchorPrefix, prefix);
  const body = useMemo(
    () =>
      renderNodes(nodes.slice(0, visibleBlocks), {
        props: pending ? { ...props, onTaskToggle: undefined } : props,
        prefix,
        firstHeading: 3,
      }),
    [nodes, visibleBlocks, pending, props, prefix]
  );
  const more = nodes.length > visibleBlocks || shown.truncated;
  // A view that promises the whole document must not stop at a parser limit.
  const plain =
    props.allBlocks && (failed || nodes.at(-1)?.kind === 'preview_limit');
  let content = failed ? shown.source : body;
  if (plain) {
    content = html`<small class="muted">Too large to format.</small>
      <div class="md-plain">${shown.source}</div>`;
  }
  const controls = markdownControls({
    pending,
    empty: nodes.length === 0,
    more,
    ready,
    truncated: hard.truncated,
    reveal: reveal.bind(null, nodes.length, visibleBlocks),
  });
  return h(
    mode === 'inline' ? 'span' : 'div',
    {
      ref,
      class: classes('markdown', `md-${variant}`, props.class),
      'aria-busy': pending || undefined,
      'data-markdown-rendered': rendered ? 'true' : undefined,
    },
    content,
    controls
  );
};
