/**
 * A framed input box as Claude Code draws it: long text wraps onto indented
 * rows, and one Ctrl-U deletes only the last of them.
 */

/** @import { createFakeTmux } from './fakes.mjs' */

const RULE = '─'.repeat(40);

/**
 * @param {string} text - Box contents
 * @param {number} width - Longest row
 * @returns {string[]} Rows broken at spaces
 */
const wrap = (text, width) => {
  const rows = [''];
  for (const word of text.split(' ').filter(Boolean)) {
    const row = rows.at(-1);
    if (row && `${row} ${word}`.length > width) {
      rows.push(word);
    } else {
      rows[rows.length - 1] = row ? `${row} ${word}` : word;
    }
  }
  return rows;
};

/**
 * Replaces the pane of a fake session by such a box.
 * @param {ReturnType<typeof createFakeTmux>} tmux - Fake session
 * @returns {{box: string, width: number, takes: {Enter: boolean, 'C-u': boolean},
 * submitted: string[], draw: () => void, set: (text: string) => void,
 * count: (key: string) => number}} The box, to lose keys and redraw it
 */
export const wrappedComposer = tmux => {
  let history = 'Claude\n\n';
  const composer = {
    box: '',
    width: 60,
    /** Which keys the CLI takes; a lost one is only logged. */
    takes: { Enter: true, 'C-u': true },
    /** @type {string[]} */
    submitted: [],
    draw() {
      const [first = '', ...rest] = wrap(composer.box, composer.width);
      const rows = [`> ${first}`, ...rest.map(row => `  ${row}`)];
      tmux.state.pane = `${history}${RULE}\n${rows.join('\n')}\n${RULE}\n`;
    },
    /** @param {string} text - What the box holds now */
    set(text) {
      composer.box = text;
      composer.draw();
    },
    /**
     * @param {string} key - `Enter` or `C-u`
     * @returns {number} How often it was pressed
     */
    count: key =>
      tmux.typed.filter(entry => Array.isArray(entry) && entry[0] === key)
        .length,
  };
  tmux.sendLine = async text => {
    tmux.typed.push(text);
    composer.set(composer.box + text);
  };
  tmux.sendKeys = async (...keys) => {
    tmux.typed.push(keys);
    if (keys[0] === 'C-u' && composer.takes['C-u']) {
      composer.set(wrap(composer.box, composer.width).slice(0, -1).join(' '));
    } else if (keys[0] === 'Enter' && composer.takes.Enter && composer.box) {
      composer.submitted.push(composer.box);
      history += `> ${composer.box}\n\n⏺ Done\n\n`;
      composer.set('');
    }
  };
  const start = tmux.newSession;
  tmux.newSession = async options => {
    await start(options);
    composer.takes = { Enter: true, 'C-u': true };
    composer.box = '';
    history = 'Claude\n\n';
  };
  composer.draw();
  return composer;
};
