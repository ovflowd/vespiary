import { maskPane, SGR } from '#web/lib/pane-lines.mjs';

import { OUTPUT_TAIL_CHARS } from './constants.mjs';
import { oldest } from './conversation-since.mjs';

/**
 * The end of a text, from the start of a line unless its last line alone is
 * too long.
 *
 * @param {string} text - The text
 * @param {number} max - The longest result
 * @returns {string} The text, or its last lines
 */
const lastLines = (text, max) => {
  if (text.length <= max) {
    return text;
  }
  const end = text.slice(-max);

  return end.slice(end.trimEnd().indexOf('\n') + 1);
};

/**
 * Masks a turn's text like a terminal pane and limits it. It masks twice what
 * it shows, or the limit could cut the start off a secret and leave a rest that
 * masking does not recognise. Such a rest can still be in the first half, so
 * only the rows of the second are shown, however short masking makes them.
 *
 * @param {string} text - The turn's text
 * @returns {string} The end of the text
 */
const masked = text => {
  const rows = lastLines(text, OUTPUT_TAIL_CHARS).split('\n').length;
  const lines = maskPane(lastLines(text, 2 * OUTPUT_TAIL_CHARS)).split('\n');

  return lastLines(lines.slice(-rows).join('\n'), OUTPUT_TAIL_CHARS);
};

/**
 * What the console shows of an orchestrator without a terminal: the text of
 * its turns. It stays in memory, so it is empty after a daemon restart.
 */
export class HeadlessConsole {
  /** @type {(() => string) | null} Reads the running turn's text so far. */
  #running = null;

  /** The text last masked: masking a long one takes too long to repeat. */
  #raw = '';

  /** That text, masked. */
  #shown = '';

  /** @type {{since?:number}|undefined} The conversation of the latest turn. */
  #turn;

  /** @type {{since?:number}|undefined} The conversation of the text shown. */
  #kept;

  /**
   * @param {number|undefined} since - When the conversation of the turn that
   * starts began, none if unknown
   * @returns {void}
   */
  began(since) {
    this.#turn = { since };
  }

  /** @returns {boolean} Whether there is no text to show */
  get empty() {
    return !this.#shown && !this.#running;
  }

  /** @returns {number|undefined} When the oldest conversation whose text can
   * be shown began */
  get since() {
    if (!this.#running) {
      return this.#kept?.since;
    }
    return this.#shown ? oldest(this.#turn, this.#kept) : this.#turn?.since;
  }

  /**
   * Shows a text, unless a turn has not said anything: the reply before it
   * stays, or a turn that follows at once would wipe it before anyone reads it.
   *
   * @param {string} text - What a turn says
   * @returns {void}
   */
  #show(text) {
    if (text && text !== this.#raw) {
      this.#raw = text;
      this.#shown = masked(text);
      this.#kept = this.#turn;
    }
  }

  /**
   * Follows a turn that starts.
   *
   * @param {() => string} read - Reads its text so far
   * @returns {void}
   */
  follow(read) {
    this.#running = read;
  }

  /**
   * Keeps what a turn said once it ended.
   *
   * @param {string} text - Its text
   * @returns {void}
   */
  keep(text) {
    this.#show(text);
    this.#raw = '';
    this.#running = null;
  }

  /**
   * The text of the running turn, or of the last one that said something.
   *
   * @param {boolean} [ansi] - Keep colours, which tmux also gives only then
   * @returns {string} The masked text
   */
  text(ansi) {
    this.#show(this.#running?.() ?? '');

    return ansi ? this.#shown : this.#shown.replaceAll(SGR, '');
  }
}
