import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';

import { classes, html } from '../../lib/html.mjs';
import { CopyButton } from '../buttons.mjs';
import { MARKDOWN_LIMITS } from './limits.mjs';

const aliases = new Map(
  Object.entries({
    js: 'javascript',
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
 * Highlights Mermaid declarations even when its drawing engine rejects a block.
 * @returns {object} The Mermaid source grammar
 */
const mermaidGrammar = () => ({
  keywords:
    'flowchart graph sequenceDiagram classDiagram stateDiagram-v2 erDiagram gantt pie gitGraph mindmap subgraph end participant branch commit checkout accTitle accDescr',
  contains: [
    { className: 'comment', begin: '%%', end: '$' },
    { className: 'string', begin: '"', end: '"' },
  ],
});

/**
 * Maps highlight.js tokens to fixed span classes without inserting its HTML.
 * @param {any[]} children - Highlight.js token tree
 * @returns {any[]} Text and syntax spans
 */
const syntax = children =>
  children.map(child => {
    if (typeof child === 'string') {
      return child;
    }
    const scope = /^[\w.-]+$/.test(child.scope ?? '')
      ? child.scope.split('.')[0]
      : '';
    return h(
      'span',
      { class: scope && `hljs-${scope}` },
      syntax(child.children)
    );
  });

/**
 * Highlights a supported short fence using self-hosted grammars.
 * @param {string} text - Code
 * @param {string} language - Canonical grammar name
 * @returns {Promise<any[]>} Highlighted text nodes
 */
const highlightCode = async (text, language) => {
  const { default: core } = await import('../../../vendor/highlight/core.mjs');
  if (language === 'mermaid') {
    core.registerLanguage(language, mermaidGrammar);
  } else {
    const grammar = new URL(
      `../../../vendor/highlight/${language}.mjs`,
      import.meta.url
    );
    const definition = await import(/* @vite-ignore */ grammar.href);
    core.registerLanguage(language, definition.default);
  }
  const result = core.highlight(text, { language });
  return syntax(result._emitter.rootNode.children);
};

/**
 * Keeps a fence readable while its optional grammar is loading.
 * @param {{ text: string, language?: string, wrap?: boolean }} props - Code and display options
 * @returns {import('../../types.d.ts').Markup} The code with its controls
 */
export const CodeBlock = ({ text, language = '', wrap = false }) => {
  const [wrapLines, setWrapLines] = useState(wrap);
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
    let current = true;
    /** Highlights the active source as the fence changes. */
    const load = async () => {
      try {
        const nodes = await highlightCode(text, canonical);
        if (current) {
          setResult({ text, language, nodes });
        }
      } catch {
        // Code is already visible while its optional grammar is unavailable.
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [text, language, canonical]);

  return html`<div class="md-code">
    <div class="md-tools">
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
    </div>
    <pre
      tabindex="0"
      aria-label="Code"
      class=${classes(wrapLines && 'md-wrap')}
    ><code>${result?.text === text && result.language === language ? result.nodes : text}</code></pre>
  </div>`;
};
