import { useEffect, useRef, useState } from 'preact/hooks';

import { MARKDOWN_LIMITS } from './limits.mjs';

/** @typedef {{ svg: string, title: string, description: string, width: number, height: number }} Diagram */
/** @typedef {{ diagram?: Diagram, error?: string }} DiagramResult */

const TOKENS = {
  surface: '--surface',
  surface2: '--surface-2',
  soft: '--accent-soft',
  accent: '--accent',
  text: '--text',
  muted: '--muted',
  info: '--info',
  ok: '--ok',
  chart4: '--chart-4',
  danger: '--danger',
};

/**
 * Resolves light-dark CSS variables to hex colors for Mermaid's color library.
 * @returns {Record<string, string>} The current palette
 */
const palette = () => {
  const swatch = [...document.querySelectorAll('.md-palette > i')].slice(
    0,
    Object.keys(TOKENS).length
  );
  const colors = Object.fromEntries(
    Object.keys(TOKENS).map((name, index) => {
      const element = swatch[index];
      const rgb = element
        ? getComputedStyle(element).color.match(/[\d.]+/g)
        : null;
      return [
        name,
        rgb
          ? `#${rgb
              .slice(0, 3)
              .map(n => Math.round(Number(n)).toString(16).padStart(2, '0'))
              .join('')}`
          : '#767676',
      ];
    })
  );
  const root = document.documentElement.dataset.theme;
  colors.dark = String(
    root === 'dark' ||
      (!root && matchMedia('(prefers-color-scheme: dark)').matches)
  );
  return colors;
};

/**
 * Recognizes only bounded reporting messages from the sandbox.
 * @param {any} data - Frame response
 * @returns {DiagramResult} A drawable image or fallback reason
 */
const response = data => {
  if (typeof data?.error === 'string') {
    return { error: data.error.slice(0, 400) };
  }
  if (
    typeof data?.svg !== 'string' ||
    data.svg.length > MARKDOWN_LIMITS.diagramSvgChars ||
    typeof data.title !== 'string' ||
    typeof data.description !== 'string' ||
    ![data.width, data.height].every(
      n => Number.isInteger(n) && n > 0 && n <= 4096
    )
  ) {
    return { error: 'The diagram renderer returned an invalid image.' };
  }
  return { diagram: data };
};

/**
 * Starts a disposable opaque-origin rendering frame, then transfers a private
 * reply port. The frame is removed as soon as it replies or times out.
 * @param {HTMLElement} host - The frame mount point
 * @param {string} source - Diagram input
 * @param {(value: DiagramResult) => void} report - Receives the result
 * @returns {() => void} Cancels the render
 */
const renderFrame = (host, source, report) => {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-label', 'Markdown diagram renderer');
  frame.hidden = true;
  frame.sandbox.add('allow-scripts');
  frame.src = '/ui/js/components/markdown/diagram-frame.html';
  const channel = new MessageChannel();
  const colors = palette();
  /** Clears a completed or superseded render. */
  const close = () => {
    clearTimeout(timer);
    channel.port1.close();
    frame.remove();
  };
  /** @param {DiagramResult} value - Final frame result */
  const finish = value => {
    close();
    report(value);
  };
  const timer = setTimeout(
    () => finish({ error: 'Diagram rendering timed out.' }),
    MARKDOWN_LIMITS.diagramTimeoutMs
  );
  channel.port1.addEventListener(
    'message',
    event => finish(response(event.data)),
    { once: true }
  );
  channel.port1.start();
  frame.addEventListener(
    'load',
    () => {
      frame.contentWindow?.postMessage(
        { type: 'markdown-diagram', source, palette: colors },
        '*',
        [channel.port2]
      );
    },
    { once: true }
  );
  host.append(frame);
  return close;
};

/**
 * Keeps the last successful image visible while the dashboard theme changes.
 * @param {string} source - The fenced Mermaid source
 * @returns {{host: import('preact').RefObject<HTMLSpanElement | null>, result: DiagramResult}} Frame mount and status
 */
export const useDiagram = source => {
  const host = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const [result, setResult] = useState(/** @type {DiagramResult} */ ({}));
  useEffect(() => {
    const mounted = host.current;
    if (!mounted || source.length > MARKDOWN_LIMITS.diagramChars) {
      setResult({ error: 'Diagram source exceeds the rendering limit.' });
      return;
    }
    /** Schedules a fresh sandbox when theme colors change. */
    const render = () => {
      cancel?.();
      cancel = renderFrame(mounted, source, setResult);
    };
    let cancel = /** @type {(() => void) | undefined} */ (undefined);
    setResult({});
    render();
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', render);
    const observer = new MutationObserver(render);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => {
      cancel?.();
      media.removeEventListener('change', render);
      observer.disconnect();
    };
  }, [source]);
  return { host, result };
};
