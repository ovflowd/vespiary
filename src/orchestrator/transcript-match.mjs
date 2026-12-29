/**
 * A soft wrap can split a word. A hard break belongs to the message,
 * including when the next row starts with a quoted prompt marker.
 * @param {string[]} rows - Rows starting after the prompt marker
 * @param {string} text - Expected submission
 * @param {boolean} [trimWrapSpaces] - Allow omitted space runs for a verified paste's transcript
 * @returns {number} Rows consumed, or zero if the text does not match
 */
export const matchedRows = (rows, text, trimWrapSpaces = false) => {
  const expected = text.replaceAll(/[^\S\n]+$/gmu, '');
  const wrapSpace = trimWrapSpaces ? / +/y : / /y;
  let offset = 0;
  for (const [i, row] of rows.entries()) {
    let part = row.trimEnd();
    if (i) {
      if (expected[offset] === '\n') {
        offset++;
        if (!expected.startsWith(part, offset)) {
          part = part.replace(/^ {2}/u, '');
        }
      } else {
        wrapSpace.lastIndex = offset;
        if (wrapSpace.test(expected)) {
          offset = wrapSpace.lastIndex;
        }
        part = part.trimStart();
      }
    }
    if (!expected.startsWith(part, offset)) {
      return 0;
    }
    offset += part.length;
    if (offset === expected.length) {
      return i + 1;
    }
  }
  return 0;
};
