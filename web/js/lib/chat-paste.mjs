/**
 * Counts clipboard lines without allocating a string per line.
 *
 * @param {string} text - Clipboard text
 * @returns {number} Lines, including a final empty one
 */
export const snippetLines = text => {
  const newline = /\r\n?|\n/g;
  let lines = 1;
  while (newline.test(text)) {
    lines += 1;
  }
  return lines;
};

/**
 * Prefer files over their clipboard text representations. Some browsers
 * expose screenshots only through items.
 *
 * @param {DataTransfer} data - Clipboard contents
 * @returns {{files: File[], snippet?: string}} Empty for native inline paste
 */
export const chatPaste = data => {
  const files = Array.from(data.files ?? []);
  if (!files.length) {
    for (const item of Array.from(data.items ?? [])) {
      const file = item.kind === 'file' && item.getAsFile();
      if (file) {
        files.push(file);
      }
    }
  }
  if (files.length) {
    return { files };
  }

  const snippet = data.getData('text/plain');
  if (snippet.length > 1000 || snippetLines(snippet) > 20) {
    return {
      files: [new File([snippet], 'pasted.txt', { type: 'text/plain' })],
      snippet,
    };
  }
  return { files };
};
