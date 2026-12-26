/** @typedef {{value:string,selectionStart:number,selectionEnd:number}} Snapshot */

/**
 * @param {Snapshot} box - Copy values before the browser mutates the field
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The current editor text and selection bounds.
 */
export const snapshot = ({ value, selectionStart, selectionEnd }) => ({
  value,
  selectionStart,
  selectionEnd,
});

/**
 * Keep the two sides of each edit, including cursor moves between edits.
 * @returns {{ readonly undo: boolean; readonly redo: boolean; record(before: Snapshot, after: Snapshot, typing?: boolean, now?: number): void; move(current: Snapshot, redo: boolean): Snapshot | undefined }} Undo and redo availability and the operations that update the edit history.
 */
export const editorHistory = () => {
  /** @type {Snapshot[]} */
  const past = [];
  /** @type {Snapshot[]} */
  const future = [];
  let time = -Infinity;
  let cursor = -1;
  return {
    /**
     * Earlier edits available.
     * @returns {boolean} Whether an older edit can be restored.
     */
    get undo() {
      return past.length > 0;
    },
    /**
     * Later edits available.
     * @returns {boolean} Whether an undone edit can be reapplied.
     */
    get redo() {
      return future.length > 0;
    },
    /** @param {Snapshot} before - Original selection
     * @param {Snapshot} after - Result
     * @param {boolean} [typing] - Ordinary text insertion
     * @param {number} [now] - Timestamp */
    record(before, after, typing = false, now = performance.now()) {
      if (before.value === after.value) {
        return;
      }
      if (
        !typing ||
        now - time > 500 ||
        cursor !== before.selectionStart ||
        cursor !== before.selectionEnd
      ) {
        past.push(before);
        if (past.length > 100) {
          past.shift();
        }
      }
      future.length = 0;
      cursor = after.selectionEnd;
      time = typing ? now : -Infinity;
    },
    /** @param {Snapshot} current - Current selection
     * @param {boolean} redo - Direction
     * @returns {Snapshot | undefined} The destination snapshot, or undefined when history cannot move.
     */
    move(current, redo) {
      const target = (redo ? future : past).pop();
      if (target) {
        (redo ? past : future).push(current);
      }
      time = -Infinity;
      return target;
    },
  };
};

/** @param {Snapshot} box - Selected text
 * @param {string} text - Replacement
 * @param {number} [offset] - Start within replacement
 * @param {number} [length] - Selected length
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The updated text and selection after replacing the selected range.
 */
const replace = (
  { value, selectionStart: start, selectionEnd: end },
  text,
  offset = text.length,
  length = 0
) => ({
  value: value.slice(0, start) + text + value.slice(end),
  selectionStart: start + offset,
  selectionEnd: start + offset + length,
});

/**
 * @param {Snapshot} box - Editor selection
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The text and bounds of the complete lines touched by the selection.
 */
const lines = ({ value, selectionStart: start, selectionEnd: end }) => {
  const next = value.indexOf('\n', end > start ? end - 1 : end);
  return {
    value,
    selectionStart: value.slice(0, start).lastIndexOf('\n') + 1,
    selectionEnd: next < 0 ? value.length : next,
  };
};

/** @param {Snapshot} box - Editor selection
 * @param {string} key - List key
 * @param {boolean} shift - Outdent
 * @returns {{ value: string; selectionStart: number; selectionEnd: number } | undefined} The edited list text and adjusted selection.
 */
export const listEdit = (box, key, shift) => {
  const range = lines(box);
  const { value, selectionStart: start, selectionEnd: end } = range;
  const text = value.slice(start, end);
  const match = /^( *)([-*+]|\d+\.)( +)(\[[ xX]\] +)?/.exec(text);
  if (!match) {
    return;
  }
  if (key === 'Tab') {
    const indented = text
      .split('\n')
      .map(line => (shift ? line.replace(/^ {1,2}/, '') : `  ${line}`))
      .join('\n');
    const delta = indented.length - text.length;
    if (!delta) {
      return;
    }
    const first = indented.split('\n')[0].length - text.split('\n')[0].length;
    return {
      ...replace(range, indented),
      selectionStart: Math.max(start, box.selectionStart + first),
      selectionEnd: Math.max(start, box.selectionEnd + delta),
    };
  }
  if (
    key !== 'Enter' ||
    shift ||
    box.selectionStart !== box.selectionEnd ||
    box.selectionStart < start + match[0].length
  ) {
    return;
  }
  if (!text.trimEnd().slice(match[0].length)) {
    return replace(range, '');
  }
  const marker = match[2].endsWith('.')
    ? `${Number.parseInt(match[2], 10) + 1}.`
    : match[2];
  return replace(box, `\n${match[1]}${marker} ${match[4] ? '[ ] ' : ''}`);
};

const markers = /** @type {Record<string,string>} */ ({
  Bold: '**',
  Italic: '_',
  Strikethrough: '~~',
  'Inline code': '`',
  Mention: '@',
  Reference: '#',
});
const prefixes = /** @type {Record<string,string>} */ ({
  Quote: '> ',
  'Bulleted list': '- ',
  'Task list': '- [ ] ',
  'Numbered list': '1. ',
});

/** @param {Snapshot} box - Selected lines
 * @param {string} action - Block style
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The formatted block and its adjusted selection.
 */
const block = (box, action) => {
  const range = lines(box);
  const body = range.value.slice(range.selectionStart, range.selectionEnd);
  const heading = action.startsWith('H') || action === 'Normal text';
  const marker = heading
    ? `${'#'.repeat(action === 'Normal text' ? 0 : Number(action[1]))} `
    : prefixes[action];
  const rows = (body || (action === 'Normal text' ? '' : action)).split('\n');
  const numbered = action === 'Numbered list';
  const remove = rows.every(line =>
    numbered ? /^\d+\. /.test(line) : line.startsWith(marker)
  );
  const result = rows
    .map((line, i) => {
      if (heading) {
        return (
          (remove || action === 'Normal text' ? '' : marker) +
          line.replace(/^#{1,6} /, '')
        );
      }
      if (remove) {
        return numbered
          ? line.replace(/^\d+\. /, '')
          : line.slice(marker.length);
      }
      const clean =
        action === 'Quote'
          ? line
          : line.replace(/^(?:[-*+] (?:\[[ xX]\] )?|\d+\. )/, '');
      return (numbered ? `${String(i + 1)}. ` : marker) + clean;
    })
    .join('\n');
  const offset = body || remove || action === 'Normal text' ? 0 : marker.length;
  return replace(range, result, offset, result.length - offset);
};

/** @param {Snapshot} box - Selected text
 * @param {string} action - Toolbar command
 * @param {string} [arg] - Destination, language or table
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The new editor text and selection after applying a formatting command.
 */
export const formatEdit = (box, action, arg = '') => {
  const start = box.selectionStart;
  if (action === 'Horizontal rule' || action === 'Table') {
    const body = arg || '---';
    const prefix = start ? '\n\n' : '';
    const insertion = `${prefix}${body}\n\n`;
    const before = box.value.slice(0, start);
    if (start === box.selectionEnd && before.endsWith(`${body}\n\n`)) {
      const length = before.endsWith(insertion)
        ? insertion.length
        : body.length + 2;
      return replace({ ...snapshot(box), selectionStart: start - length }, '');
    }
    return replace(box, insertion);
  }
  if (prefixes[action] || /^H[1-4]$/.test(action) || action === 'Normal text') {
    return block(box, action);
  }
  return wrap(box, action, arg);
};

/** @param {string} action - Inline action
 * @param {string} arg - Destination or language
 * @returns {string[]} The opening and closing markers for the requested inline format.
 */
const delimiters = (action, arg) => {
  if (action === 'Link' || action === 'Image') {
    return [action === 'Image' ? '![' : '[', `](${arg})`];
  }
  if (action === 'Code block') {
    return [`\`\`\`${arg}\n`, '\n```'];
  }
  const marker = markers[action];
  return [marker, marker === '@' || marker === '#' ? '' : marker];
};

/** @param {Snapshot} box - Selection
 * @param {string} action - Inline action
 * @param {string} arg - Destination or language
 * @returns {{ value: string; selectionStart: number; selectionEnd: number }} The new text and selection after adding the formatting markers.
 */
const wrap = (box, action, arg) => {
  const { value, selectionStart: start, selectionEnd: end } = box;
  const selected = value.slice(start, end);
  const [left, right] = delimiters(action, arg);
  const plain = unwrap(box, action);
  if (plain) {
    return plain;
  }
  if (
    selected.startsWith(left) &&
    selected.endsWith(right) &&
    selected.length >= left.length + right.length
  ) {
    const inner = selected.slice(left.length, selected.length - right.length);
    return replace(box, inner, 0, inner.length);
  }
  const body =
    selected ||
    ({ Mention: 'person', Reference: 'issue', Image: 'alt text' }[action] ??
      action);
  const prefix =
    action === 'Code block' && start && value[start - 1] !== '\n' ? '\n' : '';
  const suffix =
    action === 'Code block' && value[end] && value[end] !== '\n' ? '\n' : '';
  return replace(
    box,
    prefix + left + body + right + suffix,
    prefix.length + left.length,
    body.length
  );
};

/** @param {Snapshot} box - Selected label or formatted text
 * @param {string} action - Formatting to remove before asking for options
 * @returns {{ value: string; selectionStart: number; selectionEnd: number } | undefined} The selected text with its surrounding formatting markers removed.
 */
export const unwrap = (box, action) => {
  const { value, selectionStart: start, selectionEnd: end } = box;
  const selected = value.slice(start, end);
  const [left, right] = delimiters(action, '');
  const link = action === 'Link' || action === 'Image';
  const fence = action === 'Code block';
  const before = value.slice(0, start);
  const after = value.slice(end);
  const opening = fence ? before.match(/```[^`\n]*\n$/)?.[0] : left;
  const closing = link ? after.match(/^\]\([^\n)]*\)/)?.[0] : right;
  if (
    opening &&
    closing !== undefined &&
    before.endsWith(opening) &&
    after.startsWith(closing)
  ) {
    return replace(
      {
        value,
        selectionStart: start - opening.length,
        selectionEnd: end + closing.length,
      },
      selected,
      0,
      selected.length
    );
  }
};
