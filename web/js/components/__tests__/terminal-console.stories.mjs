import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { terminalRows } from '../../lib/terminal.mjs';
import { PaneSnapshot } from '../../pages/orchestrator/pane-snapshot.mjs';
import { TerminalConsole } from '../terminal-console.mjs';

const idle = [
  '╭────────────────────────────╮',
  '│ ✻ Claude Code              │',
  '╰────────────────────────────╯',
  '',
  '❯ ',
];
const busy = [
  '\x1b[1;38;5;215m✻ Working…\x1b[0m',
  '  ⎿  Reading CHANGELOG.md',
  '\x1b[32m✔ 32 tests passed\x1b[0m',
  '\x1b[2m  2 files changed\x1b[0m',
  '\x1b[4mhttps://example.org\x1b[0m',
];

/** @type {import('@storybook/preact-vite').Meta<typeof TerminalConsole>} */
export default {
  title: 'Data/TerminalConsole',
  component: TerminalConsole,
  args: { columns: 80, rows: terminalRows(idle) },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Idle = {};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Busy = {
  args: { rows: terminalRows(busy) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = canvas.getByRole('region');
    await expect(box).toHaveStyle({ fontSize: '14px' });
    await expect(canvas.queryByRole('link')).toBeNull();
    await userEvent.click(canvas.getByText('A+'));
    await expect(box).toHaveStyle({ fontSize: '15px' });
    await userEvent.click(canvas.getByText('Show the full screen'));
    await expect(box.clientHeight).toBeGreaterThan(window.innerHeight / 2);
    await userEvent.click(canvas.getByText('Exit full screen'));
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const LongLines = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const view = canvas.getByRole('region');
    await expect(view.scrollWidth).toBeGreaterThan(view.clientWidth);
    const rule = canvas.getByText('─'.repeat(220));
    await expect(rule.getClientRects().length).toBe(1);
    view.scrollTop = 0;
    const jump = await canvas.findByText('Jump to live');
    await userEvent.click(jump);
    await waitFor(() => expect(view.scrollTop).toBeGreaterThan(0));
  },
  args: {
    columns: 220,
    rows: terminalRows([
      '─'.repeat(220),
      ...Array.from({ length: 80 }, (_, n) => `Line ${n}`),
      `⏺ ${'Reading source files… '.repeat(9)}`,
    ]),
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const SmallScreen = {
  render: () =>
    html`<div class="card">
      <${TerminalConsole}
        columns=${120}
        rows=${terminalRows([...idle, ...busy])}
      />
    </div>`,
};

let opens = 0;
let closes = 0;
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Live = {
  render: () => html`<${PaneSnapshot} id="main" />`,
  beforeEach: () => {
    const real = api.stream;
    opens = closes = 0;
    api.stream = () => {
      opens++;
      const source = Object.assign(new EventTarget(), {
        close: () => {
          closes++;
        },
      });
      queueMicrotask(() =>
        source.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ keep: 0, columns: 120, lines: busy }),
          })
        )
      );
      return /** @type {EventSource} */ (source);
    };
    return () => {
      api.stream = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const label = await canvas.findByText('Following live');
    await userEvent.click(canvas.getByText('Pause'));
    await waitFor(() => expect(closes).toBe(1));
    await expect(label).toHaveTextContent('Paused');
    await userEvent.click(canvas.getByText('Resume'));
    await waitFor(() => expect(opens).toBe(2));
    await userEvent.click(canvas.getByText('Collapse pane'));
    await waitFor(() => expect(closes).toBe(2));
    await userEvent.click(canvas.getByText('Expand pane'));
    await waitFor(() => expect(opens).toBe(3));
    try {
      Object.defineProperty(document, 'hidden', {
        value: true,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(closes).toBe(3));
    } finally {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await waitFor(() => expect(opens).toBe(4));
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Fallback = {
  render: () => html`<${PaneSnapshot} id="main" />`,
  beforeEach: () => {
    const { get, stream } = api;
    let count = 0;
    api.stream = () => {
      throw new Error('Offline');
    };
    api.get = async () => ({
      mode: 'tmux',
      text: `Frame ${++count}\nTOKEN=hidden`,
    });
    return () => {
      Object.assign(api, { get, stream });
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = await canvas.findByRole('region', {
      name: 'Orchestrator pane (read-only)',
    });
    await expect(box).toHaveTextContent('TOKEN=[redacted]');
    const range = document.createRange();
    range.selectNodeContents(canvas.getByText('TOKEN=[redacted]'));
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const button = await canvas.findByText('Copy selection');
    const original = navigator.clipboard.writeText;
    let copied = '';
    try {
      navigator.clipboard.writeText = async text => {
        copied = text;
      };
      await userEvent.click(button);
      await expect(copied).toBe('TOKEN=[redacted]');
    } finally {
      navigator.clipboard.writeText = original;
      selection?.removeAllRanges();
    }
    await userEvent.click(canvas.getByText('Refresh'));
    await waitFor(() => expect(box).toHaveTextContent('Frame 2'));
  },
};
