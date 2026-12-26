import { h } from 'preact';

import { jobReference } from '../../lib/job-references.mjs';
import { referenceUrl } from '../../lib/references.mjs';
import { ReferenceChip } from '../reference-chip.mjs';
import { inlineReferences } from '../reference-inline.mjs';
import { Tooltip } from '../tooltip.mjs';
import { safeHref } from './urls.mjs';

/** @import { VNode } from 'preact' */
/** @import { MarkdownProps, Reference, ReferenceKind } from './types.d.ts' */

const EMOJI = new Map(
  Object.entries({
    '+1': '👍',
    '-1': '👎',
    check: '✔️',
    white_check_mark: '✅',
    warning: '⚠️',
    heart: '❤️',
    tada: '🎉',
    rocket: '🚀',
    sparkles: '✨',
    bug: '🐛',
    eyes: '👀',
  })
);

// A repository starts only at the first of its characters: trying each one of
// a long row of dots or dashes freezes the page.
const WORD =
  /(?<![\w@/])(?:#?j_[a-z0-9]{22}|(?<![.-])[\w.-]+\/[\w.-]+#\d+|#\d+|@[\w-]+|[0-9a-f]{7,40})(?![\w@/])|:[\w+-]+:/gi;

/**
 * Builds an anchor with the dashboard's fixed navigation policy.
 * @param {string} href - Validated destination
 * @param {any} children - Its visible label
 * @param {MarkdownProps} props - Surface navigation settings
 * @param {{chip?: boolean}} [options] - Presentation
 * @returns {VNode} The link
 */
export const anchor = (href, children, props, { chip } = {}) =>
  h(Tooltip, {
    content: href,
    toggleOnClick: false,
    children: h(
      'a',
      {
        href,
        class: chip ? 'md-reference' : undefined,
        rel: 'noopener noreferrer nofollow',
        target:
          /^https?:/.test(href) ||
          (props.openRouteLinksInNewTab && href.startsWith('#/'))
            ? '_blank'
            : undefined,
        /**
         * @param {MouseEvent} event - Link activation
         * @returns {void | undefined} The click handler result, if an activation handler ran.
         */
        onClick: event => props.onLinkClick?.(href, event),
      },
      children
    ),
  });

/**
 * Lets the surface opt into reference chips without accepting markup.
 * @param {Reference} reference - A source reference
 * @param {MarkdownProps} props - The resolving surface
 * @returns {VNode | null} The resolved chip
 */
export const resolved = (reference, props) => {
  if (
    !props.resolveReference &&
    reference.kind === 'url' &&
    referenceUrl(reference.value)
  ) {
    return h(ReferenceChip, {
      refText: reference.value,
      children: reference.value,
    });
  }
  const match = props.resolveReference?.(reference);
  const href = match && safeHref(match.href);
  return href
    ? anchor(href, match.label ?? reference.value, props, { chip: true })
    : null;
};

/**
 * Identifies the candidate's reference family.
 * @param {string} value - Matched text
 * @returns {ReferenceKind} Reference family
 */
const referenceKind = value => {
  if (value.startsWith('@')) {
    return 'mention';
  }
  return value.includes('#') ? 'issue' : 'commit';
};

/**
 * @param {string} value - Matched text
 * @param {MarkdownProps} props - The resolving surface
 * @param {boolean} linked - Whether the text is already inside an anchor
 * @returns {any} What replaces the text, or null to leave it as it is
 */
const wordNode = (value, props, linked) => {
  if (value.startsWith(':')) {
    return EMOJI.get(value.slice(1, -1)) ?? null;
  }
  if (linked) {
    return null;
  }
  if (/^#?j_[a-z0-9]{22}$/i.test(value)) {
    return jobReference(value, props.openRouteLinksInNewTab);
  }
  return resolved({ kind: referenceKind(value), value }, props);
};

/**
 * Scans visible text for shortcodes and reference candidates outside links.
 * @param {string} text - Plain text tokens
 * @param {MarkdownProps} props - The resolving surface
 * @param {boolean} linked - Whether the text is already inside an anchor
 * @returns {any[]} Text and chip nodes
 */
export const words = (text, props, linked) => {
  const parts = [];
  let from = 0;
  for (const match of text.matchAll(WORD)) {
    const value = match[0];
    const index = match.index ?? 0;
    const node = wordNode(value, props, linked);
    // Unmatched text stays whole, so `github:owner/repo#1` keeps its prefix.
    if (node === null) {
      continue;
    }
    parts.push(text.slice(from, index), node);
    from = index + value.length;
  }
  parts.push(text.slice(from));
  return linked || props.resolveReference
    ? parts
    : parts.map(part =>
        typeof part === 'string' ? inlineReferences(part) : part
      );
};
