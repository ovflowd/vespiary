import { h } from 'preact';

import { classes } from '../../lib/html.mjs';
import { CopyButton } from '../buttons/copy-button.mjs';
import { CodeBlock } from './code.mjs';
import { toggleTask } from './extensions.mjs';
import { sectionUrl } from './heading-links.mjs';
import { Mermaid } from './mermaid.mjs';
import { anchor, resolved, words } from './references.mjs';
import { imageTarget, safeHref } from './urls.mjs';

/** @import { MarkdownProps, Node } from './types.d.ts' */
/** @typedef {{ props: MarkdownProps, prefix: string, firstHeading: number }} Context */

const headingTag = /^h[1-6]$/;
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
 * Keys a heading by its source line, which stays the same as the preview grows.
 * @param {string} prefix - Document namespace
 * @param {Node} node - A parsed heading
 * @returns {string} The heading ID
 */
const headingId = (prefix, node) => `${prefix}-heading-${node.line}`;

/**
 * Matches a legacy ID using the slug and occurrence order used to copy it.
 * @param {Node} node - A parsed heading
 * @param {string} prefix - Document namespace
 * @param {Map<string, number>} occurrences - Headings already visited by slug
 * @returns {string} The legacy heading ID
 */
const legacyHeadingId = (node, prefix, occurrences) => {
  const slug =
    label(node.children)
      .toLowerCase()
      .trim()
      .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
      .replaceAll(/\s+/gu, '-') || 'section';
  const seen = (occurrences.get(slug) ?? 0) + 1;
  occurrences.set(slug, seen);
  return `${prefix}-${slug}${seen > 1 ? `-${seen}` : ''}`;
};

/**
 * Resolves a copied heading and the top-level preview block to reveal.
 * @param {Node[]} nodes - Parsed document
 * @param {string} prefix - Document namespace
 * @param {{ id: string, legacy: boolean }} target - Copied heading ID and format
 * @returns {{ id: string, block: number } | null} Current element ID and block
 */
export const findHeading = (nodes, prefix, target) => {
  const occurrences = new Map();
  let id = '';
  /**
   * @param {Node} node - A block or its descendant
   * @returns {boolean} Whether the check passes for a block or its descendant.
   */
  const contains = node => {
    if (node.children.some(contains)) {
      return true;
    }
    if (!headingTag.test(node.kind)) {
      return false;
    }
    const current = headingId(prefix, node);
    const copied = target.legacy
      ? legacyHeadingId(node, prefix, occurrences)
      : current;
    if (copied !== target.id) {
      return false;
    }
    id = current;
    return true;
  };
  const block = nodes.findIndex(contains);
  return block < 0 ? null : { id, block };
};

/**
 * Gives each heading a namespaced copyable anchor.
 * @param {Node} node - A heading
 * @param {Context} context - Document state
 * @param {any[]} children - Rendered heading contents
 * @returns {any} Heading with its copy control
 */
const heading = (node, context, children) => {
  const id = headingId(context.prefix, node);
  const level = Math.min(6, Number(node.kind[1]) + context.firstHeading - 1);
  return h(
    'div',
    { class: 'md-heading' },
    h(`h${level}`, { id }, children),
    context.props.anchorPrefix &&
      context.props.copyHeadingLinks &&
      h(CopyButton, {
        /**
         * Copies a heading URL while preserving the dashboard route.
         * @returns {string} Copies a heading URL while preserving the dashboard route.
         */
        text: () => sectionUrl(id),
        name: `Copy link to ${label(node.children) || 'section'}`,
        label: 'Copy link',
        compact: true,
      })
  );
};

/**
 * Uses navigation for images so rendering never fetches the source.
 * @param {Node} node - Image metadata
 * @param {MarkdownProps} props - Surface navigation settings
 * @returns {any} The link or placeholder
 */
const imageLink = (node, props) => {
  const name = node.text || 'Image';
  const href = imageTarget(node.href ?? '');
  return href
    ? anchor(href, name, props)
    : h(
        'span',
        { class: 'md-image-placeholder' },
        `${name} · Image unavailable`
      );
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
 * Renders a namespaced footnote marker or back link, without nesting anchors.
 * @param {Node} node - A footnote token
 * @param {Context} context - Document state
 * @param {boolean} linked - Whether inside a link
 * @returns {any} The rendered footnote control or marker
 */
const footnote = (node, { prefix, props }, linked) => {
  const target = `${prefix}-footnote-${node.start}`;
  const back = `${prefix}-footnote-ref-${node.start}-${node.line}`;
  const backlink = node.kind === 'footnote_anchor';
  const text = backlink ? `Back to reference ${node.start}` : `[${node.start}]`;
  const content = linked ? text : jump(backlink ? back : target, text, props);
  return backlink
    ? h('span', { class: 'md-footnote-back' }, content)
    : h('sup', { id: back }, content);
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
  if (headingTag.test(node.kind)) {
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
 * Handles approved links and offers autolinks to the reference resolver.
 * @param {Node} node - A parsed link
 * @param {Context} context - Document state
 * @param {boolean} linked - Whether inside a link
 * @returns {any} The resulting link or text
 */
const link = (node, context, linked) => {
  const href = linked ? null : safeHref(node.href ?? '');
  const children = renderNodes(node.children, context, linked || href !== null);
  if (!href) {
    return children;
  }
  const chip =
    /^https?:/.test(href) &&
    /^(?:https?:\/\/|www\.|#\d+$|[a-f\d]{7,40}$)/i.test(label(node.children))
      ? resolved({ kind: 'url', value: href }, context.props)
      : null;
  return chip || anchor(href, children, context.props);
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
        return linked ? node.text : imageLink(node, props);
      case 'code':
        return code(node, props);
      case 'footnote_ref':
      case 'footnote_anchor':
        return footnote(node, context, linked);
      case 'a':
        return link(node, context, linked);
      default:
        return structure(
          node,
          context,
          renderNodes(node.children, context, linked)
        );
    }
  });
