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
