import { stripVTControlCharacters } from 'node:util';

/** @import { Client, CommandContext } from './types.d.ts' */

/**
 * How many columns a terminal QR code takes: its widest line, colours left
 * out.
 *
 * @param {string} drawing - The code as the daemon drew it
 * @returns {number} The columns
 */
const widthOf = drawing =>
  Math.max(
    ...stripVTControlCharacters(drawing)
      .split('\n')
      .map(line => [...line].length)
  );

/**
 * Prints a sign-in link's QR code, which the daemon draws, for a phone to
 * open the link: on stdout, or stderr with `--json`. The drawing is ANSI
 * colours that only a terminal shows, and a code wider than the terminal
 * would wrap into one no phone reads, so either gets a warning instead. The
 * sign-in goes on either way, since the link is printed too.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {string} path - The sign-in's QR code route
 * @returns {Promise<void>}
 */
export const printSignInQr = async (ctx, client, path) => {
  const stream = ctx.out.json ? ctx.io.stderr : ctx.io.stdout;

  if (!stream.isTTY) {
    ctx.out.warn(
      'no QR code: it is drawn only on a terminal, so open the link'
    );

    return;
  }

  let drawn;

  try {
    drawn = await client.get(path, { format: 'terminal' });
  } catch (error) {
    ctx.out.warn(`no QR code: ${/** @type {Error} */ (error).message}`);

    return;
  }

  const width = widthOf(drawn.terminal);

  if (stream.columns && width > stream.columns) {
    ctx.out.warn(
      `the QR code needs a terminal ${width} columns wide: widen this one or open the link`
    );

    return;
  }

  stream.write('Or scan the link with a phone:\n');
  stream.write(drawn.terminal);
};
