import { h } from 'preact';

import { safeHref } from './markdown/urls.mjs';
import { ReferenceChip } from './reference-chip.mjs';

/** @import {Markup} from '../types.d.ts' */

const tokens =
  /(^|[\s(])(@(?:pe_[a-z\d]+|agent-[\w.-]+)|(?:(?:github|gitlab|gitea):)?(?:[\w.-]+\/)+[\w.-]+[#!][1-9]\d{0,14}|https:\/\/[^\s<>"\]]+)/gi;

/**
 * Render bounded inline references, preserving all other text and line breaks.
 * @param {string} text - Plain message or log text
 * @param {boolean} [urls] - Parse bare URLs when a Markdown parser hasn't already done it
 * @returns {Markup[]} Text and safe components
 */
export const inlineReferences = (text, urls = false) => {
  if (text.length > 200_000) {
    return [text];
  }
  const output = [];
  let previous = 0;
  let count = 0;
  for (const match of text.matchAll(tokens)) {
    const [, prefix, raw] = match;
    const url = raw.startsWith('https://');
    if ((url && !urls) || count === 24) {
      continue;
    }
    // Only the first mark of a row starts a match: trying each one of a long
    // row freezes the page in some browsers.
    const token = raw.replace(/(?<![),.;:!?])[),.;:!?]+$/, '');
    if (url && !safeHref(token)) {
      continue;
    }
    const start = match.index + prefix.length;
    output.push(text.slice(previous, start));
    output.push(
      h(ReferenceChip, { key: start, refText: token, children: token })
    );
    previous = start + token.length;
    count += 1;
  }
  output.push(text.slice(previous));
  return output;
};
