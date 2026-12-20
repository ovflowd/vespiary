import { h } from 'preact';
import { useState } from 'preact/hooks';

import { classes, html } from '../../lib/html.mjs';
import { CopyButton } from '../buttons.mjs';
import { CodeBlock } from './code.mjs';
import { toggleTask } from './extensions.mjs';
import { Mermaid } from './mermaid.mjs';
import { anchor, resolved, words } from './references.mjs';
import { imageTarget, safeHref } from './urls.mjs';

/** @import { MarkdownProps, Node } from './types.d.ts' */
/** @typedef {{ props: MarkdownProps, prefix: string, headings: Map<string, number>, firstHeading: number }} Context */

const fixedTags = new Set([
  'p',
  'ul',
  'ol',
  'li',
  'blockquote',
  'hr',
  'strong',
  'em',
  's',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'details',
  'summary',
]);
const alertLabel = new Map(
  Object.entries({
    note: 'Note',
    tip: 'Tip',
    important: 'Important',
    warning: 'Warning',
    caution: 'Caution',
  })
);

/**
 * Reads section titles and accessible task labels from safe nodes.
 * @param {Node[]} nodes - Nested Markdown nodes
 * @returns {string} Visible text
 */
const label = nodes =>
  nodes.map(node => node.text || label(node.children)).join('');

/**
 * Creates a predictable ID within the document's own namespace.
 * @param {string} text - The heading text
 * @returns {string} The local section name
 */
const slugOf = text =>
  text
    .toLowerCase()
    .trim()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
    .replaceAll(/\s+/gu, '-') || 'section';

/**
 * Preserves hash routing and places the section in its query on the dashboard.
 * @param {string} id - The target element ID
 * @returns {string} The URL to copy
 */
const sectionUrl = id => {
  const url = new URL(window.location.href);
  if (!url.hash.startsWith('#/')) {
    url.hash = id;
    return url.href;
  }
  const [path, query] = url.hash.split('?');
  const next = new URLSearchParams(query);
  next.set('md', id);
  url.hash = `${path}?${next}`;
  return url.href;
};

/**
 * Gives each heading a namespaced copyable anchor.
 * @param {Node} node - A heading
 * @param {Context} context - Document state
 * @param {any[]} children - Rendered heading contents
 * @returns {any} Heading with its copy control
 */
const heading = (node, context, children) => {
  const text = label(node.children);
  const slug = slugOf(text);
  const seen = (context.headings.get(slug) ?? 0) + 1;
  context.headings.set(slug, seen);
  const id = `${context.prefix}-${slug}${seen > 1 ? `-${seen}` : ''}`;
  const level = Math.min(6, Number(node.kind[1]) + context.firstHeading - 1);
  return h(
    'div',
    { class: 'md-heading' },
    h(`h${level}`, { id }, children),
    h(CopyButton, {
      /** Copies a heading URL while preserving the dashboard route. */
      text: () => sectionUrl(id),
      name: `Copy link to ${text || 'section'}`,
      label: 'Copy link',
      compact: true,
    })
  );
};

/**
 * Displays an approved image or a privacy-preserving placeholder.
 * @param {{ node: Node, props: MarkdownProps }} options - Source and policy
 * @returns {any} The image or placeholder
 */
const Image = ({ node, props }) => {
  const [failed, setFailed] = useState(false);
  const name = node.text || 'Image';
  const origin = globalThis.location?.origin ?? 'https://vespiary.invalid';
  const target = imageTarget(node.href ?? '', origin);
  if (target?.kind === 'local' && !failed) {
    return h('img', {
      src: target.src,
      alt: node.text ?? '',
      title: node.title,
      loading: 'lazy',
      decoding: 'async',
      /** Swaps a failed image for its placeholder. */
      onError: () => setFailed(true),
    });
  }
  return html`<span class="md-image-placeholder">
    ${name} ·
    ${
      target?.kind === 'remote' && props.allowRemoteImages
        ? anchor(target.src, 'Load image in a new tab', props)
        : 'Image unavailable'
    }
  </span>`;
};

/**
 * Scrolls to a local target without changing the dashboard's route.
 * @param {string} id - Namespaced target
 * @param {any} children - Link label
 * @param {MarkdownProps} props - Surface settings
 * @returns {any} The local link
 */
const jump = (id, children, props) =>
  anchor(`#${id}`, children, {
    ...props,
    /** @param {string} href - Local link
     * @param {MouseEvent} event - Link activation */
    onLinkClick: (href, event) => {
      props.onLinkClick?.(href, event);
      if (!event.defaultPrevented) {
        event.preventDefault();
        document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
      }
    },
  });

/**
 * Renders a namespaced footnote reference or back link.
 * @param {Node} node - A footnote token
 * @param {Context} context - Document state
 * @returns {any} The local link
 */
const footnote = (node, { prefix, props }) => {
  const target = `${prefix}-footnote-${node.start}`;
  const back = `${prefix}-footnote-ref-${node.start}-${node.line}`;
  if (node.kind === 'footnote_anchor') {
    return h(
      'span',
      { class: 'md-footnote-back' },
      jump(back, `Back to reference ${node.start}`, props)
    );
  }
  return h('sup', { id: back }, jump(target, `[${node.start}]`, props));
};

/**
 * Adds a task checkbox controlled by the parent editor.
 * @param {Node} node - Task item
 * @param {MarkdownProps} props - Surface settings
 * @param {any[]} children - Rendered label
 * @returns {any} Task item with its checkbox
 */
const task = (node, { onTaskToggle, source }, children) => {
  const { checked, line } = node;
  return h(
    'li',
    { class: 'md-task' },
    h('input', {
      type: 'checkbox',
      checked,
      disabled: !onTaskToggle || line === undefined,
      'aria-label': label(node.children).trim() || 'Task',
      /** Applies the edit only while the task still identifies the same line. */
      onChange: () => {
        if (line !== undefined) {
          onTaskToggle?.(current =>
            current === source ? toggleTask(current, line, !checked) : current
          );
        }
      },
    }),
    children
  );
};

/**
 * Decorates allowed structural tags with generated attributes only.
 * @param {Node} node - A structural token
 * @param {Context} context - Document state
 * @param {any[]} children - Rendered descendants
 * @returns {any} The structural element
 */
const structure = (node, context, children) => {
  const { props } = context;
  if (node.kind === 'table') {
    return h(
      'div',
      {
        class: classes('md-table', props.stickyHeader && 'md-sticky'),
        role: 'region',
        'aria-label': 'Markdown table',
        tabIndex: 0,
      },
      h('table', null, children)
    );
  }
  if (/^h[1-6]$/.test(node.kind)) {
    return heading(node, context, children);
  }
  if (node.kind === 'li' && node.checked !== undefined) {
    return task(node, props, children);
  }
  const tone = alertLabel.get(node.info ?? '');
  if (node.kind === 'blockquote' && tone) {
    return h(
      'aside',
      { class: `md-alert md-${node.info}`, 'aria-label': tone },
      h('strong', { class: 'md-alert-title' }, tone),
      children
    );
  }
  return element(node, context.prefix, children);
};

/**
 * Renders fixed block and phrasing elements with their generated attributes.
 * @param {Node} node - Structural token
 * @param {string} prefix - Document namespace
 * @param {any[]} children - Rendered descendants
 * @returns {any} The rendered node
 */
const element = (node, prefix, children) => {
  if (node.kind === 'footnote_open') {
    return h('li', { id: `${prefix}-footnote-${node.id}` }, children);
  }
  if (node.kind === 'footnote_block_open') {
    return h(
      'section',
      { class: 'md-footnotes', 'aria-label': 'Footnotes' },
      h('ol', null, children)
    );
  }
  if (fixedTags.has(node.kind)) {
    return h(
      node.kind,
      {
        start:
          node.kind === 'ol' && Number.isSafeInteger(node.start)
            ? node.start
            : undefined,
        scope: node.kind === 'th' ? 'col' : undefined,
        class: node.align ? `align-${node.align}` : undefined,
      },
      children
    );
  }
  return children;
};

/**
 * Recovers a percent-encoded section name after Markdown-it normalizes a URL.
 * @param {string} href - A validated fragment
 * @returns {string} The local section name
 */
const fragmentName = href => {
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
};

/**
 * Handles approved links and offers autolinks to the reference resolver.
 * @param {Node} node - A parsed link
 * @param {Context} context - Document state
 * @param {any[]} children - Rendered label
 * @returns {any} The resulting link or text
 */
const link = (node, context, children) => {
  const href = safeHref(node.href ?? '');
  if (!href) {
    return children;
  }
  if (href.startsWith('#') && !href.startsWith('#/')) {
    return jump(
      `${context.prefix}-${slugOf(fragmentName(href))}`,
      children,
      context.props
    );
  }
  const chip =
    /^https?:/.test(href) &&
    /^(?:https?:\/\/|www\.)/i.test(label(node.children))
      ? resolved({ kind: 'url', value: href }, context.props)
      : null;
  return chip || anchor(href, children, context.props, { title: node.title });
};

/**
 * Renders a complete diagram fence or the readable code fallback.
 * @param {Node} node - A fenced code block
 * @param {MarkdownProps} props - Code display options
 * @returns {any} Code or diagram
 */
const code = (node, props) => {
  const text = node.text ?? '';
  return node.info?.toLowerCase() === 'mermaid' && !node.incomplete
    ? h(Mermaid, { source: text })
    : h(CodeBlock, { text, language: node.info, wrap: props.wrapCode });
};

/**
 * Renders escaped text and fixed elements from the safe Markdown AST.
 * @param {Node[]} nodes - Nodes to display
 * @param {Context} context - Per-document rendering state
 * @param {boolean} [linked] - Whether inside a link
 * @returns {any[]} Rendered nodes
 */
export const renderNodes = (nodes, context, linked = false) =>
  nodes.map(node => {
    const { props } = context;
    switch (node.kind) {
      case 'text':
        return words(node.text ?? '', props, linked);
      case 'softbreak':
        return props.softBreaks ? h('br', null) : '\n';
      case 'hardbreak':
        return h('br', null);
      case 'preview_limit':
        return h(
          'span',
          { class: 'muted md-limit' },
          'Markdown structure limit reached.'
        );
      case 'code_inline':
        return h('code', null, node.text);
      case 'image':
        return linked ? node.text : h(Image, { key: node.href, node, props });
      case 'code':
        return code(node, props);
      case 'footnote_ref':
      case 'footnote_anchor':
        return footnote(node, context);
      case 'a':
        return link(node, context, renderNodes(node.children, context, true));
      default:
        return structure(
          node,
          context,
          renderNodes(node.children, context, linked)
        );
    }
  });
