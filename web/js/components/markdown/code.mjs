import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';

import { classes, html } from '../../lib/html.mjs';
import { CopyButton } from '../buttons/copy-button.mjs';
import { MARKDOWN_LIMITS } from './limits.mjs';

/** @import { Markup } from '../../types.d.ts' */

const aliases = new Map(
  Object.entries({
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    sh: 'bash',
    shell: 'bash',
    yml: 'yaml',
    toml: 'ini',
    py: 'python',
    rs: 'rust',
    html: 'xml',
    svg: 'xml',
    md: 'markdown',
  })
);
const languages = new Set([
  'javascript',
  'typescript',
  'json',
  'yaml',
  'ini',
  'bash',
  'python',
  'go',
  'rust',
  'diff',
  'sql',
  'xml',
  'css',
  'markdown',
  'mermaid',
]);

/**
 * Maps highlight.js tokens to fixed span classes without inserting its HTML.
 * @param {any[]} children - Highlight.js token tree
 * @param {(text: string) => Markup} [inline] - Shows the text of a token
 * @returns {any[]} Text and syntax spans
 */
const syntax = (children, inline = text => text) =>
  children.map(child => {
    if (typeof child === 'string') {
      return inline(child);
    }
    const scope = /^[\w.-]+$/.test(child.scope ?? '')
      ? child.scope.split('.')[0]
      : '';
    return h(
      'span',
      { class: scope && `hljs-${scope}` },
      syntax(child.children, inline)
    );
  });

/** @type {Worker | undefined} */
let worker;
/** @type {Promise<unknown>} */
let queue = Promise.resolve();

/**
 * Highlights code outside the page's thread: a crafted block can keep one
 * regular expression busy for minutes, and only ending its worker stops it.
 * @param {string} text - Code
 * @param {string} language - Canonical grammar name
 * @returns {Promise<any[] | null>} Token tree, null to keep the plain text
 */
const askWorker = (text, language) =>
  new Promise(resolve => {
    const asked = (worker ??= new Worker(
      new URL('./highlight-worker.mjs', import.meta.url),
      { type: 'module' }
    ));
    const timeout = setTimeout(() => {
      asked.terminate();
      worker = undefined;
      resolve(null);
    }, MARKDOWN_LIMITS.workerTimeoutMs);
    asked.addEventListener(
      'message',
      event => {
        clearTimeout(timeout);
        resolve(event.data);
      },
      { once: true }
    );
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    asked.postMessage({ text, language });
  });

/**
 * Highlights one fence at a time, so all share a worker and an answer always
 * belongs to the fence that waits for it.
 * @param {string} text - Code
 * @param {string} language - Canonical grammar name
 * @param {AbortSignal} signal - Skips a fence that changed or went away
 * @returns {Promise<any[] | null>} Token tree, null to keep the plain text
 */
const highlightCode = async (text, language, signal) => {
  const before = queue;
  const { promise, resolve } = Promise.withResolvers();
  queue = promise;
  await before;
  try {
    if (signal.aborted) {
      return null;
    }
    const tokens = await askWorker(text, language);
    return tokens;
  } finally {
    resolve(null);
  }
};

const DIFF = String.raw`^(?:diff --git |--- [^\n]+\n\+\+\+ |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)`;

/**
 * Recognizes unified diffs by their headers. Arbitrary output can contain
 * lines starting with plus or minus without being a diff.
 * @param {string} text - Job output or report
 * @returns {'diff' | undefined} Its grammar, if recognized
 */
export const diffLanguage = text =>
  new RegExp(DIFF, 'u').test(text) ? 'diff' : undefined;

/**
 * Finds a diff that other output, such as a warning, comes before.
 * @param {string} text - Command output
 * @returns {number} Where it starts, or -1
 */
export const diffStart = text => text.search(new RegExp(DIFF, 'mu'));

/**
 * Highlights a code fragment with the same limits and worker as fenced code.
 * @param {string} text - Visible source
 * @param {string} [language] - Grammar name or alias
 * @param {(text: string) => Markup} [inline] - Shows the text of a token
 * @returns {Markup} Syntax spans, or null until highlighting succeeds
 */
export const useHighlightedCode = (text, language = '', inline) => {
  const [result, setResult] = useState(
    /** @type {{ text: string, language: string, nodes: any[] } | null} */ (
      null
    )
  );
  const canonical =
    aliases.get(language.toLowerCase()) ?? language.toLowerCase();
  useEffect(() => {
    if (
      !languages.has(canonical) ||
      text.length > MARKDOWN_LIMITS.highlightedChars
    ) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    /** Highlights the active source as the fence changes. */
    const load = async () => {
      try {
        const tokens = await highlightCode(text, canonical, signal);
        if (tokens && !signal.aborted) {
          setResult({ text, language, nodes: syntax(tokens, inline) });
        }
      } catch {
        // Code is already visible while its optional grammar is unavailable.
      }
    };
    void load();
    return () => controller.abort();
  }, [text, language, canonical]);

  return result?.text === text && result.language === language
    ? result.nodes
    : null;
};

/**
 * Highlights inline code within the caller's existing layout.
 * @param {{text: string, language: string, fallback?: Markup, inline?: (text: string) => Markup}} props - Source,
 * grammar, readable content while the worker runs and how to show the text of
 * a token, such as with links
 * @returns {Markup} Escaped text or syntax spans
 */
export const HighlightedCode = ({ text, language, fallback = text, inline }) =>
  useHighlightedCode(text, language, inline) ?? fallback;

/**
 * Keeps a fence readable while its optional grammar is loading.
 * @param {{ text: string, language?: string, wrap?: boolean, tools?: boolean }} props - Code and display options
 * @returns {Markup} The code. Unless `tools` is off,
 * it has its controls and is a stop for the keyboard, to scroll it
 */
export const CodeBlock = ({
  text,
  language = '',
  wrap = false,
  tools = true,
}) => {
  const [wrapLines, setWrapLines] = useState(wrap);
  const highlighted = useHighlightedCode(text, language);

  return html`<div class="md-code">
    ${
      tools
        ? html`<div class="md-tools">
            <span>${language || 'Plain text'}</span>
            <button
              type="button"
              class="ghost small"
              aria-pressed=${wrapLines}
              onClick=${() => setWrapLines(!wrapLines)}
            >
              Wrap lines
            </button>
            <${CopyButton} text=${text} label="Copy code" />
          </div>`
        : null
    }
    <pre
      tabindex=${tools ? 0 : undefined}
      aria-label="Code"
      class=${classes(wrapLines && 'md-wrap')}
    ><code>${highlighted ?? text}</code></pre>
  </div>`;
};
