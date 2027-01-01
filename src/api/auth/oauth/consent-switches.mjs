import {
  BOXES,
  closeOver,
  defaultBoxes,
  heldBoxes,
  ROWS,
  unmetNeeds,
} from '#access/catalogue.mjs';
import { TOOL_TAGS } from '#access/tags.mjs';

import { hasAction, principalOf } from '../rights.mjs';
import { escapeHtml } from './page.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { TokenPermission } from '#services/types.d.ts' */
/** @import { PendingRequest } from './types.d.ts' */

// The switches of the consent page: which it offers, how it shows them, and
// what an answer grants.

/** The switches some MCP tool counts: any other would do a client nothing. */
const TOOL_BOXES = new Set(
  [...TOOL_TAGS.values()].flatMap(tag => [...tag.any, ...tag.with])
);

// No client approves, so the landings switch would say what is not so.
TOOL_BOXES.delete('landings:write');

export const OWNER_LABEL =
  'use all your owner permissions except approvals and actions requiring a passkey';

/** What writing says beside the row's name, where its own words would not do. */
const WRITE_LABELS = /** @type {Record<string, string>} */ ({
  'approvals:write': 'deny approvals',
  'server-approvals:write': 'deny those of the server',
});

/**
 * @param {Auth} auth - Current session
 * @returns {{ offered: TokenPermission[], boxes: string[] }} The owner's
 * switch, for an owner, and the others
 */
export const offeredTo = auth => ({
  offered: auth.role === 'admin' ? ['owner'] : [],
  boxes: heldBoxes(principalOf(auth)).filter(box => TOOL_BOXES.has(box)),
});

/**
 * @param {string} box - A switch
 * @param {string} help - The words of its row
 * @returns {string} What it says beside the row's name
 */
const words = (box, help) => {
  if (box.endsWith(':read')) {
    return 'read';
  }

  return WRITE_LABELS[box] ?? help.replace(/^Write: /, 'write: ');
};

/**
 * @param {readonly string[]} offered - The switches to show
 * @returns {string} Them as checkboxes, row by row, those a new token starts
 * with ticked
 */
export const switchesOf = offered => {
  const on = new Set(defaultBoxes());

  return ROWS.flatMap(row =>
    [`${row.id}:read`, `${row.id}:write`]
      .filter(box => offered.includes(box))
      .map(
        box =>
          `<label><input type="checkbox" name="allow_${box}"${on.has(box) ? ' checked' : ''} /> ${escapeHtml(`${row.name}: ${words(box, row.help)}`)}</label>`
      )
  ).join('\n');
};

/**
 * What the person ticked of what they may still give. A page of an older
 * version grants its list, as before; one with switches grants those, with
 * what comes with them, and drops one without another it needs.
 *
 * @param {Auth} auth - Who approves
 * @param {PendingRequest} pending - What was offered
 * @param {Record<string,unknown>} form - What they ticked
 * @returns {{ permissions?: TokenPermission[], access?: string[] } | null} The
 * grant's list and switches; null when a page with switches had none ticked
 */
export const chosen = (auth, pending, form) => {
  /**
   * @param {string} name - A checkbox
   * @returns {boolean} Whether it was ticked
   */
  const ticked = name => form[`allow_${name}`] === 'on';
  const permissions = pending.offered?.filter(
    action =>
      ticked(action) &&
      (action === 'owner' ? auth.role === 'admin' : hasAction(auth, action))
  );

  if (!pending.boxes) {
    return { permissions };
  }

  if (permissions?.includes('owner')) {
    return { permissions: ['owner'], access: [] };
  }

  const boxes = offeredTo(auth).boxes;
  const wanted = closeOver(
    pending.boxes.filter(box => ticked(box) && boxes.includes(box))
  ).filter(box => BOXES.has(box) && boxes.includes(box));
  const unmet = new Set(unmetNeeds(wanted).map(({ box }) => box));
  const access = wanted.filter(box => !unmet.has(box));

  return access.length > 0 ? { permissions: [], access } : null;
};
