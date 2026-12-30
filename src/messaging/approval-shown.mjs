/**
 * What an announcement holds of an approval, kind by kind: chat takes a yes
 * only to what it shows whole.
 */
import { MASKED_TOKEN } from '#security/patterns.mjs';
import {
  GATE_OWNER_KIND,
  ISSUE_WRITE_KIND,
  MCP_CONFIRM_KIND,
  NODE_FILES_FETCH_KIND,
  NODE_FILES_PUT_KIND,
  QUEUE_CLEAR_KIND,
  SOURCE_WRITE_KIND,
  SYSTEM_APPROVAL_KINDS,
  SYSTEM_UPDATE_KIND,
} from '#services/constants.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import {
  APPROVAL_DETAIL_SHOWN,
  CHAT_ANSWER_ROOM,
  CHAT_ISSUE_BASE_ROOM,
  SUMMARY_CHARS,
} from './constants.mjs';
import { formatMessage } from './format.mjs';

/** @import { Approval } from '#services/types.d.ts' */

/** The details every announcement lists, on lines of their own. */
export const LISTED_DETAILS = ['cwd', 'path', 'project', 'branch', 'reason'];

/** @returns {boolean} Always: the summary says all that a yes does */
const isSummaryEnough = () => true;

/**
 * @param {Approval} approval - A question about an MCP server
 * @returns {boolean} Whether it is about one tool call
 */
const isToolCall = ({ detail }) => detail.tool !== undefined;

/**
 * @param {Approval} approval - A confirmation
 * @returns {boolean} Whether the tool that asked names all a yes does
 */
const isSaidWhole = ({ detail }) => detail.whole === true;

/**
 * No message holds what a written file will hold.
 *
 * @param {Approval} approval - A write back
 * @returns {boolean} Whether it only deletes
 */
const onlyDeletes = ({ summary }) =>
  /^[^\n]*\n0 to add or change, /.test(summary);

/**
 * @param {Approval} approval - A fetch of a node's file
 * @returns {boolean} Whether the summary names the whole path
 */
const namesPath = ({ summary, detail }) =>
  summary.includes(String(detail.path));

/**
 * @param {Approval} approval - A drop of a file on a node
 * @returns {boolean} Whether the summary names the whole file name
 */
const namesFile = ({ summary, detail }) =>
  summary.includes(JSON.stringify(detail.name));

/**
 * What more than its announcement each kind Vespiary files needs for a yes in
 * chat. A kind without an entry holds more than a message does, such as the
 * prompt of a held job, so a new one is approved elsewhere until it has one.
 *
 * @type {Record<string, (approval: Approval) => boolean>}
 */
const SHOWN_WHOLE = {
  // One tool call. A server's declaration has no tool and is never listed.
  'mcp-server': isToolCall,
  // A yes in chat is one more review round.
  approval: isSummaryEnough,
  [QUEUE_CLEAR_KIND]: isSummaryEnough,
  [SYSTEM_UPDATE_KIND]: isSummaryEnough,
  [MCP_CONFIRM_KIND]: isSaidWhole,
  [ISSUE_WRITE_KIND]: isSaidWhole,
  [SOURCE_WRITE_KIND]: onlyDeletes,
  [NODE_FILES_FETCH_KIND]: namesPath,
  [NODE_FILES_PUT_KIND]: namesFile,
};

/**
 * Whether every detail of a request anybody may file is in its announcement. A
 * yes to it allows what its requester says, so nothing may be left out.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} True when no detail is left out
 */
const detailsShown = ({ kind, summary, detail }) => {
  const known = ['command', ...LISTED_DETAILS];

  // Words of the gate hook that its command and summary hold already.
  if (isGate(kind)) {
    known.push('scope', 'tool', 'why');
  }
  if (
    kind === 'request' &&
    summary.includes(`Yes \u2014 ${detail.yes}. No \u2014 ${detail.no} (`)
  ) {
    known.push('requestId', 'yes', 'no', 'default');
  }

  return Object.entries(detail).every(
    ([key, value]) =>
      value === null ||
      value === '' ||
      (known.includes(key) &&
        (!LISTED_DETAILS.includes(key) || typeof value === 'string'))
  );
};

/** Markup that keeps a part of a text out of sight: a link's address, a
 * spoiler, or Discord's codes for a name, a picture or a time. Underscores that
 * open a word are taken out of it. */
const HIDING_MARKUP =
  /\]\(|\|\||<(?:a?:\w+:|t:|[@#])[^<>\s]*>|(?<![\p{L}\p{N}_])__/u;

/** Where platforms disagree on what is code: chat cannot be checked past it. */
const UNCLEAR_CODE = /``|\\`/;

/**
 * @param {string} kind - The kind of an approval
 * @returns {boolean} Whether it is a question of the gate hook
 */
const isGate = kind => kind === 'gate' || kind === GATE_OWNER_KIND;

/**
 * Whether the summary and the listed details read in chat as they are stored.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} True when nothing is cut, hidden or masked
 */
const readsAsStored = ({ kind, summary, detail }) => {
  const listed = LISTED_DETAILS.map(key => detail[key]).filter(
    value => typeof value === 'string'
  );
  const command = typeof detail.command === 'string' ? detail.command : '';
  // Code, and the gate's command shown on its own line, are read there as they
  // are.
  const prose = summary
    .replaceAll(/`[^`\n]*`/g, '')
    .replaceAll(isGate(kind) ? command : '', '');

  return (
    summary.length <= SUMMARY_CHARS &&
    visibleText(summary) === summary &&
    !HIDING_MARKUP.test(prose) &&
    // This covers fences, which drop the word after them on some platforms.
    !UNCLEAR_CODE.test(summary) &&
    listed.every(
      value =>
        value.length <= APPROVAL_DETAIL_SHOWN &&
        !value.includes('\n') &&
        visibleText(value) === value
    ) &&
    ![summary, command, ...listed].some(
      value => value.includes('[redacted]') || MASKED_TOKEN.test(value)
    )
  );
};

/**
 * Whether one message of every platform holds the announcement, with the line
 * on how to answer it.
 *
 * @param {string} text - The description of an approval
 * @returns {boolean} True when no platform cuts it
 */
export const fitsOneMessage = text => {
  let cut = false;

  for (const platform of /** @type {const} */ ([
    'discord',
    'telegram',
    'slack',
    'whatsapp',
  ])) {
    formatMessage(
      platform,
      {
        kind: 'approval',
        text: `${text}\n\n${'.'.repeat(CHAT_ANSWER_ROOM)}`,
        at: 0,
        issueBase: `https://${'x'.repeat(CHAT_ISSUE_BASE_ROOM)}/`,
      },
      () => {
        cut = true;
      }
    );
  }

  return !cut;
};

/**
 * Whether an approval's summary and listed details are all that a yes allows,
 * and chat shows them as they are stored.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} True when nothing is left out, cut, hidden or masked
 */
export const holdsAll = approval => {
  const rule = SYSTEM_APPROVAL_KINDS.includes(approval.kind)
    ? SHOWN_WHOLE[approval.kind]
    : detailsShown;

  return Boolean(rule?.(approval)) && readsAsStored(approval);
};
