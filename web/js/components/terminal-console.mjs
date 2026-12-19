import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { atEnd } from '../lib/terminal.mjs';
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
 * Track display controls independently of live frame changes.
 * @param {TerminalRow[]} rows - Current screen and history
 * @param {number} [columns] - Screen width
 */
const useViewport = (rows, columns) => {
  const box = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [size, setSize] = useState(14);
  const [fit, setFit] = useState(false);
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
  useLayoutEffect(() => {
    const view = box.current;
    if (!view) {
      return;
    }
    view.style.setProperty('--cols', String(columns ?? 80));
    view.style.setProperty('--console-size', `${size}px`);
    if (pinned) {
      view.scrollTop = view.scrollHeight;
    }
  }, [rows, columns, size, fit, full, pinned]);

  /** @param {number} delta - Font step in pixels */
  const resize = delta => {
    setFit(false);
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
 * A focusable read-only terminal. Selection and scrolling stay local.
 * @param {{rows:TerminalRow[],columns?:number,actions?:Markup}} props - Redacted output, with tmux width when known
 * @returns {Markup} Viewport and display controls
 */
export const TerminalConsole = ({ rows, columns, actions }) => {
  const viewport = useViewport(rows, columns);
  const { box, size, fit, setFit, resize } = viewport;
  const { full, setFull, pinned, setPinned } = viewport;
  const selected = useSelection(box);
  /** Read only the same printable runs shown in the viewport. */
  const copy = () =>
    selected ||
    rows.map(row => row.runs.map(run => run.text).join('')).join('\n');
  return html`<div class=${classes('console', full && 'console-full')}>
    <div class="row console-tools">
      ${actions}
      <button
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
      ${!!columns && html`<button type="button" class="small" aria-pressed=${fit} onClick=${() => setFit(!fit)}>Fit</button>`}
      <button type="button" class="small" onClick=${() => setFull(!full)}>
        ${full ? 'Exit full screen' : 'Show the full screen'}
      </button>
      <${CopyButton}
        label=${selected ? 'Copy selection' : 'Copy all'}
        text=${copy}
      />
      ${!pinned && html`<button type="button" class="small primary" onClick=${() => setPinned(true)}>Jump to live</button>`}
    </div>
    <div
      ref=${box}
      role="region"
      aria-label="Orchestrator pane (read-only)"
      tabindex="0"
      class=${classes('log', 'console-view', !!columns && 'console-grid', fit && !!columns && 'console-fit')}
      onScroll=${() => {
        if (box.current) {
          setPinned(atEnd(box.current));
        }
      }}
    >
      ${rows.map(row => html`<${Line} row=${row} />`)}
    </div>
  </div>`;
};
