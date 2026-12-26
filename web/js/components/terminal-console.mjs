import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import { consoleSize } from '../lib/console-size.mjs';
import { classes, html } from '../lib/html.mjs';
import { atEnd, screenRows } from '../lib/terminal.mjs';
import { useCopy } from '../lib/use-copy.mjs';
import { IconButton } from './buttons/icon-button.mjs';

/** @import { RefObject } from 'preact' */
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
 * @param {RefObject<HTMLDivElement|null>} box - Viewport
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

/** @import { ConsoleSize } from '../lib/console-size.mjs' */
/** @typedef {(size:ConsoleSize)=>void} Report */

/**
 * Measure the actual monospace font independently of the received frame.
 * @param {RefObject<HTMLDivElement|null>} box - Viewport
 * @param {number} size - Font size
 * @param {Report|undefined} report - Request a new stream geometry
 * @param {number} revision - Explicit fit requests
 */
const useFit = (box, size, report, revision) => {
  useLayoutEffect(() => {
    const view = box.current;
    if (!view) {
      return;
    }
    view.style.setProperty('--console-size', `${size}px`);
    const cell = view.querySelector('.console-cell');
    if (!cell || !report) {
      return;
    }
    // A late ResizeObserver notification can repeat the initial measurement.
    // Keep this local so an explicit Fit still requests a fresh stream.
    /** @type {ConsoleSize|undefined} */
    let previous;
    let timer = 0;
    /** Coalesce drag and font layout events before reconnecting. */
    const measure = () => {
      const { width, height } = cell.getBoundingClientRect();
      const css = getComputedStyle(view);
      const w =
        view.clientWidth -
        Number.parseFloat(css.paddingLeft) -
        Number.parseFloat(css.paddingRight);
      const h =
        view.clientHeight -
        Number.parseFloat(css.paddingTop) -
        Number.parseFloat(css.paddingBottom);
      if (!width || !height || w <= 0 || h <= 0) {
        return;
      }
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const next = consoleSize(w / width, h / height);
        if (previous?.columns === next.columns && previous.rows === next.rows) {
          return;
        }
        previous = next;
        report(next);
      }, 180);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    observer.observe(cell);
    measure();
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [size, report, revision]);
};

/**
 * @param {boolean|undefined} full - Full screen requested by the header
 * @param {((value:boolean)=>void)|undefined} onFull - Notify the header
 * @returns {{ expanded: boolean; setFull: (value: boolean) => void }} The expanded and set full.
 */
const useFullscreen = (full, onFull) => {
  const [local, setLocal] = useState(false);
  const expanded = full ?? local;
  const setFull = onFull ?? setLocal;
  useLayoutEffect(() => {
    if (!expanded) {
      return;
    }
    /** @param {KeyboardEvent} event - Document key */
    const escape = event => {
      if (event.key === 'Escape') {
        setFull(false);
      }
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [expanded, setFull]);
  return { expanded, setFull };
};

/**
 * @param {{size:number,setSize:(size:number)=>void,fit:()=>void}} props - Font controls
 * @returns {Markup} Font and grid actions
 */
const FontControls = ({ size, setSize, fit }) => html`
  <span role="group" aria-label="Font size" class="console-font">
    <${IconButton}
      label=${`A− Decrease font size (${size}px)`}
      disabled=${size <= 12}
      onClick=${() => setSize(size - 1)}
      >A−<//
    >
    <${IconButton}
      label=${`A+ Increase font size (${size}px)`}
      disabled=${size >= 28}
      onClick=${() => setSize(size + 1)}
      >A+<//
    >
    <${IconButton}
      label=${`Fit to viewer (${size}px)`}
      icon="fitConsole"
      onClick=${fit}
    />
  </span>
`;
/**
 * @param {{rows:TerminalRow[],box:RefObject<HTMLDivElement|null>}} props - Capture and selection
 * @returns {Markup} Clipboard action
 */
const CopyScreen = ({ rows, box }) => {
  const selected = useSelection(box);
  const [copied, copy] = useCopy(
    () =>
      selected ||
      rows.map(row => row.runs.map(run => run.text).join('')).join('\n')
  );
  const copyLabel = selected
    ? 'Copy selection'
    : 'Copy visible screen and scrollback';
  return html`
    <${IconButton}
      icon=${copied ? 'check' : 'copy'}
      label=${copied ? 'Copied' : copyLabel}
      onClick=${copy}
    />
  `;
};

/**
 * @param {{rows:TerminalRow[],columns?:number,height?:number,actions?:Markup,report?:Report,full?:boolean,onFull?:(full:boolean)=>void,name?:string,notice?:Markup,skeleton?:Markup}} props - Redacted output and stream controls
 * @returns {Markup} Read-only terminal with native scrollback
 */
export const TerminalConsole = props => {
  const { rows, columns, actions, report, full, onFull, name, notice } = props;
  const box = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [size, setSize] = useState(14);
  const [revision, refit] = useState(0);
  const { expanded, setFull } = useFullscreen(full, onFull);
  const [pinned, setPinned] = useState(true);
  const shown = useMemo(
    () => (columns ? screenRows(rows, columns) : rows),
    [rows, columns]
  );
  useFit(box, size, report, revision);
  useLayoutEffect(() => {
    const view = box.current;
    if (view && pinned) {
      view.scrollTop = view.scrollHeight;
    }
  }, [shown, size, expanded, pinned]);
  return html`<div class=${classes('console', expanded && 'console-full')}>
    <div class="row control-row console-tools" data-size="small">
      ${actions}
      <span class="console-buttons">
        <${FontControls}
          size=${size}
          setSize=${setSize}
          fit=${() => refit(revision + 1)}
        />
        <${CopyScreen} rows=${rows} box=${box} />
        <${IconButton}
          icon=${expanded ? 'exitFullscreen' : 'fullscreen'}
          label=${expanded ? 'Exit full screen' : 'Show the full screen'}
          onClick=${() => setFull(!expanded)}
        />
      </span>
    </div>
    ${notice}
    <div
      ref=${box}
      role="region"
      aria-label=${['Orchestrator pane (read-only)', name].filter(Boolean).join(' ')}
      tabindex="0"
      class=${classes('log', 'console-view', !!columns && 'console-grid')}
      onScroll=${() => {
        if (box.current) {
          setPinned(atEnd(box.current));
        }
      }}
    >
      <span class="console-cell" aria-hidden="true"></span>
      <div class="console-screen">
        ${props.skeleton || shown.map(row => html`<${Line} row=${row} />`)}
      </div>
    </div>
    ${!pinned && html`<button type="button" class="small primary console-jump" onClick=${() => setPinned(true)}>Jump to live</button>`}
  </div>`;
};
