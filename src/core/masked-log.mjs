/** @import { KeyMask } from './key-mask.mjs' */

/** @typedef {{ line: Buffer, text: string }} Piece */

/**
 * A record with another text in the place of its own.
 *
 * @param {Buffer} line - One line of JSON
 * @param {string} text - The text it was read for
 * @param {string} left - What to put there
 * @returns {Buffer} The record, or a mark when the text is not one value in it
 */
const withText = (line, text, left) => {
  let found = false;
  let record;
  try {
    record = JSON.parse(line.toString(), (_, value) => {
      found ||= value === text;
      return value === text ? left : value;
    });
  } catch {
    // Its own mask left no JSON.
  }
  return Buffer.from(`${found ? JSON.stringify(record) : '[redacted]'}\n`);
};

/**
 * A log that is masked before it is written. It gets the same bytes as it would
 * without a mask, except where a key is. Only what may be the first characters
 * of a key waits for what comes next.
 *
 * An agent can print its answer in small pieces, one record each. So a key can
 * also be split over records, where it is looked for in their texts.
 */
export class MaskedLog {
  /** @type {KeyMask} */
  #mask;

  /** @type {(bytes: Buffer) => void} */
  #sink;

  /** @type {Buffer[]} */
  #ready = [];

  /**
   * Output that is not looked at yet. All of a chunk at once is much faster
   * than each of its lines.
   *
   * @type {Buffer[]}
   */
  #taken = [];

  /** The end of the output, as one character per byte. */
  #tail = '';

  /** @type {Piece[]} */
  #pieces = [];

  /** What the pieces are part of. */
  #kind = '';

  /**
   * @param {KeyMask} mask - Finds the keys
   * @param {(bytes: Buffer) => void} sink - Stores what is safe
   */
  constructor(mask, sink) {
    this.#mask = mask;
    this.#sink = sink;
  }

  /** @param {Buffer | string} chunk - Output, cut anywhere */
  write(chunk) {
    this.add(Buffer.from(chunk));
    this.send();
  }

  /**
   * Takes output that `send` or `write` passes on.
   *
   * @param {Buffer} bytes - Output, cut anywhere
   */
  add(bytes) {
    this.#releasePieces();
    this.#taken.push(bytes);
  }

  /** Masks what `add` took. */
  #maskTaken() {
    if (!this.#taken.length) {
      return;
    }
    const bytes =
      this.#taken.length === 1 ? this.#taken[0] : Buffer.concat(this.#taken);
    this.#taken = [];
    const text = this.#tail + bytes.toString('latin1');
    const safe = this.#mask.mask(text);
    const open = this.#mask.openAt(safe);
    if (safe.length === bytes.length && open === safe.length && safe === text) {
      this.#ready.push(bytes);
    } else {
      this.#ready.push(Buffer.from(safe.slice(0, open), 'latin1'));
    }
    this.#tail = safe.slice(open);
  }

  /**
   * Takes a record that holds a piece of a longer text.
   *
   * @param {Buffer} line - The record with its line break
   * @param {string} text - The piece
   * @param {string} kind - What it is a piece of
   */
  addPiece(line, text, kind) {
    if (kind !== this.#kind) {
      this.#releasePieces();
      this.#kind = kind;
    }
    this.#releaseTail();
    const record = line.toString('latin1');
    const safe = this.#mask.mask(record);
    this.#pieces.push(
      safe === record
        ? { line, text }
        : { line: Buffer.from(safe, 'latin1'), text: this.#mask.mask(text) }
    );
    // It changes nothing for the waiting ones, however many there are.
    if (!text && this.#pieces.length > 1) {
      return;
    }
    this.#cutPieces();
    const open = this.#mask.openAt(this.#pieces.map(p => p.text).join(''));
    let end = 0;
    let done = 0;
    for (const piece of this.#pieces) {
      end += piece.text.length;
      if (end > open) {
        break;
      }
      this.#ready.push(piece.line);
      done++;
    }
    this.#pieces.splice(0, done);
  }

  /** Takes a key out that is split over the waiting pieces. */
  #cutPieces() {
    if (this.#pieces.length < 2) {
      return;
    }
    const safe = this.#mask.maskAcross(this.#pieces.map(piece => piece.text));
    this.#pieces = this.#pieces.map((piece, index) => {
      const text = safe[index];
      return text === piece.text
        ? piece
        : { line: withText(piece.line, piece.text, text), text };
    });
  }

  /** Lets the waiting pieces go: another text follows. */
  #releasePieces() {
    // Not all as arguments of one call: there can be too many.
    for (const { line } of this.#pieces) {
      this.#ready.push(line);
    }
    this.#pieces = [];
  }

  /** Lets the waiting end go. */
  #releaseTail() {
    this.#maskTaken();
    if (this.#tail) {
      this.#ready.push(Buffer.from(this.#tail, 'latin1'));
      this.#tail = '';
    }
  }

  /** Stores what was taken and can no longer change. */
  send() {
    this.#maskTaken();
    if (this.#ready.length) {
      const bytes =
        this.#ready.length === 1 ? this.#ready[0] : Buffer.concat(this.#ready);
      this.#ready = [];
      this.#sink(bytes);
    }
  }

  /** Stores the rest: nothing follows. */
  flush() {
    this.#releasePieces();
    this.#releaseTail();
    this.send();
  }
}
