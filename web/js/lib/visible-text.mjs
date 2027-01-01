/**
 * Text as somebody must see it who says yes to it: � for each control
 * character, each invisible one, such as those that reverse the text after
 * them, and each blank that a shell takes for part of a word. Spaces, tabs and
 * line breaks stay.
 *
 * @param {string} text - A command, or a file an agent reads
 * @returns {string} The text with nothing hidden in it
 */
export const visibleText = text =>
  text
    .replaceAll('\r\n', '\n')
    // No Unicode property says so, but the first four draw nothing either: a
    // Khitan filler, two blank hieroglyphs and an empty Braille cell.
    .replaceAll(
      /(?![ \t\n])[\u{16fe4}\u{13441}\u{13442}\u2800\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu,
      '\ufffd'
    );

// Each only changes how the emoji it follows looks.
const EMOJI_LOOK =
  /(?<=\p{Extended_Pictographic})\ufe0f|(?<=\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?)\u200d(?=\p{Extended_Pictographic})/gu;

/**
 * A file as `visibleText` shows text, but with its emoji whole: marks in every
 * other line of a diff would teach people to pass over them.
 *
 * @param {string} text - A patch or a file
 * @returns {string} The text with nothing hidden in it
 */
export const visibleSource = text => {
  let shown = '';
  let from = 0;

  for (const { 0: look, index } of text.matchAll(EMOJI_LOOK)) {
    shown += visibleText(text.slice(from, index)) + look;
    from = index + look.length;
  }

  return shown + visibleText(text.slice(from));
};

/**
 * A path or name as `visibleText` shows text, on one line.
 *
 * @param {string} name - The path or name
 * @returns {string} The name with nothing hidden in it
 */
export const visibleName = name =>
  visibleText(name).replaceAll(/[\n\t]/g, '\ufffd');
