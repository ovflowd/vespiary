import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { atEnd, screenRows } from '../lib/terminal.mjs';
import { CopyButton } from './buttons.mjs';

/** @import { TerminalRow, Ink } from '../lib/terminal.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Set numeric-derived colours through CSSOM under style-src 'self'.
 * @param {Ink} ink - The run's attributes
 * @returns {(node:HTMLElement|null)=>void} Span ref
 */
const paint = ink => node => {
  if (node) {
    node.style.color = ink.inverse
      ? (ink.bg ?? 'var(--log-bg)')
      : (ink.fg ?? '');
    node.style.backgroundColor = ink.inverse
      ? (ink.fg ?? 'var(--log-text)')
      : (ink.bg ?? '');
  }
};

/**
 * Keep stable rows intact when only the status line repaints.
 * @param {{row:TerminalRow}} props - A logical terminal line
 * @returns {Markup} Selectable text
 */
const Line = ({ row }) =>
  useMemo(
    () =>
      html`<div class="console-line">
        ${row.runs.map(({ ink, text }) => html`<span ref=${paint(ink)} class=${classes(ink.bold && 'console-bold', ink.dim && 'console-dim', ink.underline && 'console-underline')}>${text}</span>`)}
      </div>`,
    [row]
  );

/**
 * @param {import('preact').RefObject<HTMLDivElement|null>} box - Viewport
 * @returns {string} Selection wholly inside the console
 */
const useSelection = box => {
  const [selected, setSelected] = useState('');
  useLayoutEffect(() => {
    /** Keep a selection available when the copy button takes focus. */
    const selection = () => {
      const range = document.getSelection();
      setSelected(
        range &&
          box.current?.contains(range.anchorNode) &&
          box.current.contains(range.focusNode)
          ? range.toString()
          : ''
      );
    };
    document.addEventListener('selectionchange', selection);
    return () => document.removeEventListener('selectionchange', selection);
  }, []);
  return selected;
};

/**
 * Keep a tmux grid within the measured content width as the card resizes.
 * @param {import('preact').RefObject<HTMLDivElement|null>} box - Viewport
 * @param {{columns?:number,fit:boolean,size:number,rows:TerminalRow[]}} settings - Width, font and rendered lines
 */
const useFit = (box, { columns, fit, size, rows }) => {
  useLayoutEffect(() => {
    const view = box.current;
    if (!view) {
      return;
    }
    view.style.setProperty('--cols', String(columns ?? 80));
    view.style.setProperty('--console-size', `${size}px`);
    const grid = view.firstElementChild;
    if (!fit || !columns || !grid) {
      return;
    }
    /** Measure actual glyph advances, including fallback fonts and rounding. */
    const adjust = () => {
      const style = getComputedStyle(view);
      const width =
        view.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight);
      if (width <= 0) {
        return;
      }
      const height = view.matches(
        '.console-full .console-view:not(.console-history)'
      )
        ? view.clientHeight -
          Number.parseFloat(style.paddingTop) -
          Number.parseFloat(style.paddingBottom)
        : Infinity;
      let font = Math.min(size, width / (columns * 0.61));
      view.style.setProperty('--console-size', `${font}px`);
      for (let i = 0; i < 3; i++) {
        const actual = grid.getBoundingClientRect();
        const scale = Math.min(width / actual.width, height / actual.height);
        if (scale >= 1 || scale <= 0) {
          break;
        }
        font = Math.max(0.1, font * scale - 0.02);
        view.style.setProperty('--console-size', `${font}px`);
      }
    };
    adjust();
    const observer = new ResizeObserver(adjust);
    observer.observe(view);
    return () => observer.disconnect();
  }, [columns, size, fit, rows]);
};

/**
 * Track display controls independently of live frame changes.
 * @param {TerminalRow[]} rows - Current screen and history
 * @param {number} [columns] - Screen width
 */
const useViewport = (rows, columns) => {
  const box = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [size, setSize] = useState(14);
  const [fit, setFit] = useState(true);
  const [full, setFull] = useState(false);
  const [pinned, setPinned] = useState(true);
  useEffect(() => {
    if (!full) {
      return;
    }
    /** @param {KeyboardEvent} event - Document key */
    const escape = event => {
      if (event.key === 'Escape') {
        setFull(false);
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [full]);
  useFit(box, { columns, fit, size, rows });
  useLayoutEffect(() => {
    const view = box.current;
    if (!view) {
      return;
    }
    if (pinned) {
      view.scrollTop = view.scrollHeight;
    }
  }, [rows, columns, size, fit, full, pinned]);

  /** @param {number} delta - Font step in pixels */
  const resize = delta => {
    setSize(size + delta);
  };

  return {
    box,
    size,
    fit,
    setFit,
    full,
    setFull,
    pinned,
    setPinned,
    resize,
  };
};

/**
 * Set a preferred font size and optionally shrink it for narrow panes.
 * @param {{viewport:ReturnType<typeof useViewport>,columns?:number}} props - Display settings
 */
const FontControls = ({ viewport, columns }) => {
  const { size, fit, setFit, resize } = viewport;
  return html`<button
      type="button"
      class="small"
      aria-label="A− Decrease font size"
      disabled=${size <= 12}
      onClick=${() => resize(-1)}
    >
      A−
    </button>
    <button
      type="button"
      class="small"
      aria-label="A+ Increase font size"
      disabled=${size >= 28}
      onClick=${() => resize(1)}
    >
      A+
    </button>
    ${!!columns && html`<button type="button" class="small" aria-pressed=${fit} onClick=${() => setFit(!fit)}>Fit</button>`}`;
};

/**
 * Show only the live screen until the reader asks for scrollback.
 * @param {TerminalRow[]} rows - Joined logical rows
 * @param {number} [columns] - Terminal width
 * @param {number} [height] - Visible rows, with a fallback for older servers
 */
const useScreen = (rows, columns, height) => {
  const [history, setHistory] = useState(false);
  const visible = height ?? 40;
  const lines = useMemo(() => {
    // Keep one extra row to detect history without measuring all 2,000 lines.
    const tail = history ? rows : rows.slice(-visible - 1);
    return columns ? screenRows(tail, columns) : tail;
  }, [rows, columns, history, visible]);
  const scrollback = history && lines.length > visible;
  const shown = useMemo(
    () => (scrollback ? lines : lines.slice(-visible)),
    [lines, scrollback, visible]
  );
  return {
    shown,
    scrollback,
    history,
    setHistory,
    hasHistory: lines.length > visible,
  };
};

/**
 * A focusable read-only terminal. Selection and scrolling stay local.
 * @param {{rows:TerminalRow[],columns?:number,height?:number,actions?:Markup}} props - Redacted output, with tmux width when known
 * @returns {Markup} Viewport and display controls
 */
export const TerminalConsole = ({ rows, columns, height, actions }) => {
  const { shown, scrollback, history, setHistory, hasHistory } = useScreen(
    rows,
    columns,
    height
  );
  const viewport = useViewport(shown, columns);
  const { box, full, setFull, pinned, setPinned } = viewport;
  const selected = useSelection(box);
  /** Preserve joined lines when copying the full capture. */
  const copy = () =>
    selected ||
    rows.map(row => row.runs.map(run => run.text).join('')).join('\n');
  return html`<div class=${classes('console', full && 'console-full')}>
    <div class="row console-tools">
      ${actions}
      <${FontControls} viewport=${viewport} columns=${columns} />
      ${
        hasHistory &&
        html`<button
          type="button"
          class="small"
          aria-pressed=${history}
          onClick=${() => {
            setHistory(!history);
            setPinned(true);
          }}
        >
          Scrollback
        </button>`
      }
      <button type="button" class="small" onClick=${() => setFull(!full)}>
        ${full ? 'Exit full screen' : 'Show the full screen'}
      </button>
      <${CopyButton}
        label=${selected ? 'Copy selection' : 'Copy all'}
        text=${copy}
      />
      ${scrollback && !pinned && html`<button type="button" class="small primary" onClick=${() => setPinned(true)}>Jump to live</button>`}
    </div>
    <div
      ref=${box}
      role="region"
      aria-label="Orchestrator pane (read-only)"
      tabindex="0"
      class=${classes('log', 'console-view', !!columns && 'console-grid', scrollback && 'console-history')}
      onScroll=${() => {
        if (box.current) {
          setPinned(atEnd(box.current));
        }
      }}
    >
      <div class="console-screen">
        ${shown.map(row => html`<${Line} row=${row} />`)}
      </div>
    </div>
  </div>`;
};
