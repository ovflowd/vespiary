/**
 * Telling Vespiary's own unsent text from a person's draft, and deleting it.
 * The box wraps and indents what was typed, so only the other characters count.
 */

import { matchesTurn } from './composer.mjs';
import { REDRAW_MS } from './constants.mjs';
import { pasteChip, promptInput } from './pane-input.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { GuardState } from './types.d.ts' */
/** @import { Reader } from './tmux/input.mjs' */
/** @import { TypedText } from './leftover-types.d.ts' */

/** A shorter start of the text could as well be someone's own first words. */
const SHORTEST_PART = 24;
/** One Ctrl-U per row of the longest text in a narrow terminal. */
const MAX_CLEARS = 60;
/** Presses in a row that may change nothing, as the one between two lines. */
const MAX_UNCHANGED = 3;

/**
 * @param {string} text - Terminal or typed text
 * @returns {string} It without whitespace
 */
const squash = text => text.replaceAll(/\s+/gu, '');

/**
 * @param {string} pane - Captured terminal
 * @param {string} text - Typed text
 * @returns {number} How often the pane shows it, however it wraps
 */
export const copies = (pane, text) =>
  squash(pane).split(squash(text)).length - 1;

/**
 * @param {string} box - What the input box holds
 * @param {Pick<TypedText, 'text' | 'chip'>} typed - What Vespiary typed
 * @returns {'whole' | 'part' | null} Whether the box holds all of it, its
 * start only, or anything else
 */
export const ownText = (box, { text, chip }) => {
  const shown = squash(box);
  if (!shown) {
    return null;
  }
  const sent = squash(text);
  if (box === chip || shown === sent) {
    return 'whole';
  }
  return sent.startsWith(shown) ? 'part' : null;
};

/**
 * @param {string} box - What the input box holds
 * @param {TypedText} typed - What Vespiary typed
 * @returns {'whole' | 'part' | null} Like `ownText`, for text found later: a
 * short start proves nothing
 */
export const leftoverOf = (box, typed) => {
  const own = ownText(box, typed);
  return own === 'part' && squash(box).length < SHORTEST_PART ? null : own;
};

/**
 * Ctrl-U deletes one row, so a wrapped text takes several. Each press needs
 * the box to still hold nothing but the start of our own text.
 * A box that emptied by itself, or a new copy in the transcript, means a late
 * Enter submitted it.
 * @param {Reader} pane - Terminal
 * @param {Pick<TypedText, 'text' | 'chip' | 'earlier'>} typed - What may be
 * deleted
 * @returns {Promise<boolean>} Whether it was deleted, not submitted
 */
export const clearOwn = async (
  { tmux, capture, unchanged, hints, driver, leading },
  typed
) => {
  let previous = '';
  let still = 0;
  let deleted = false;
  for (let press = 0; press <= MAX_CLEARS; press++) {
    const shown = await capture();
    const box = promptInput(shown, hints);
    if (box === '') {
      const { text, earlier = Infinity } = typed;
      return press > 0 && copies(shown, text) <= earlier;
    }
    still = box === previous ? still + 1 : 0;
    deleted ||= previous !== '' && still === 0;
    // A first press that changes nothing shows that the key is not taken.
    if (
      !box ||
      still > (deleted ? MAX_UNCHANGED : 0) ||
      !ownText(box, typed) ||
      !unchanged(shown, box) ||
      !leading()
    ) {
      return false;
    }
    previous = box;
    await tmux.sendKeys('C-u');
    await driver.sleep(REDRAW_MS);
  }
  return false;
};

/**
 * The claim on a text ends once it was submitted or someone edited it: brought
 * back by the CLI, or recalled with the arrow keys, it is theirs.
 * @param {GuardState} guard - Current session
 * @param {string} box - What the input box holds
 * @param {string} pane - The capture it is from
 */
const disown = (guard, box, pane) => {
  const { typed } = guard;
  if (!typed) {
    return;
  }
  // With the box empty, a new copy of the text is in the transcript. An
  // earlier turn can read the same.
  const over = box
    ? !ownText(box, typed)
    : copies(pane, typed.text) > (typed.earlier ?? 0);
  if (over) {
    delete guard.typed;
  } else if (!box && typed.chip) {
    // The label of a paste is no proof later: a person's own can read the same.
    guard.typed = { ...typed, chip: '' };
  }
};

/**
 * Until the first echo an empty box may be a redraw. After the echo,
 * any visible edit or clear ends ownership, even if the text is recalled.
 * @param {GuardState} guard - Current session
 * @param {string} pane - Captured terminal
 * @param {PaneHints} hints - Active provider
 * @returns {string | null}
 * Observed text, or null when the pane does not expose it.
 */
export const observeInput = (guard, pane, hints) => {
  const input = promptInput(pane, hints);
  const owned = guard.outstanding;
  if (owned && input !== null) {
    if (owned.provisional && !input) {
      disown(guard, input, pane);
      return input;
    }
    if (
      owned.provisional &&
      (matchesTurn(input, owned.input) || pasteChip(input, owned.input))
    ) {
      guard.outstanding = { ...owned, input, provisional: false };
      // A late chip is ours as much as one seen at once.
      if (guard.typed && pasteChip(input, owned.input)) {
        guard.typed = { ...guard.typed, chip: input };
      }
    } else if (input !== owned.input) {
      delete guard.outstanding;
    }
  }
  if (input !== null) {
    disown(guard, input, pane);
  }
  return input;
};
