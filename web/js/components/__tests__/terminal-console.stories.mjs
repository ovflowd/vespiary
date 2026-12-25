import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { terminalRows } from '../../lib/terminal.mjs';
import { PaneSnapshot } from '../../pages/orchestrator/pane-snapshot.mjs';
import { IconButton } from '../buttons.mjs';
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
  subcomponents: { IconButton },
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
    await userEvent.click(canvas.getByLabelText(/Fit to viewer/));
    await expect(box).toHaveStyle({ fontSize: '14px' });
    await expect(canvas.queryByRole('link')).toBeNull();
    await userEvent.click(canvas.getByText('A+'));
    await expect(box).toHaveStyle({ fontSize: '15px' });
    await userEvent.click(canvas.getByLabelText('Show the full screen'));
    await expect(box.clientHeight).toBeGreaterThan(window.innerHeight / 2);
    await userEvent.click(canvas.getByLabelText('Exit full screen'));
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const LongLines = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const view = canvas.getByRole('region');
    await expect(view.scrollHeight).toBeGreaterThan(view.clientHeight);
    await expect(canvas.getByText('Line 0')).toBeInTheDocument();
    await userEvent.click(canvas.getByLabelText('Show the full screen'));
    await userEvent.keyboard('{Escape}');
    await expect(canvas.getByLabelText('Show the full screen')).toBeVisible();
    const rule = canvas.getByText('─'.repeat(220));
    await expect(rule.getClientRects().length).toBe(1);
    view.scrollTop = 0;
    const jump = await canvas.findByText('Jump to live');
    await userEvent.click(jump);
    await waitFor(() => expect(view.scrollTop).toBeGreaterThan(0));
  },
  args: {
    columns: 220,
    height: 24,
    rows: terminalRows([
      ...Array.from({ length: 240 }, (_, n) => `Line ${n}`),
      '─'.repeat(220),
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

let endpoint = '';
let opens = 0;
let closes = 0;
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Live = {
  render: () =>
    html`<${PaneSnapshot} id="main" item=${{ state: 'working' }} />`,
  beforeEach: () => {
    localStorage.removeItem('vespiary.console.person_story.main');
    const real = api.stream;
    opens = closes = 0;
    api.stream = path => {
      endpoint = path;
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
      localStorage.removeItem('vespiary.console.person_story.main');
      api.stream = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Open console in full screen'));
    await waitFor(() => expect(opens).toBe(1));
    await expect(endpoint).toMatch(/pane\/stream\?columns=\d+&rows=\d+$/u);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(closes).toBe(1));
    await userEvent.click(canvas.getByLabelText('Expand console'));
    await waitFor(() => expect(opens).toBe(2));
    await userEvent.click(canvas.getByLabelText('Live – pause live updates'));
    await waitFor(() => expect(closes).toBe(2));
    await userEvent.click(
      canvas.getByLabelText('Paused – resume live updates')
    );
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
    // Deliver another resize without changing the integer client height.
    // Wait through the 180 ms fit debounce before requesting a fresh fit.
    const view = canvas.getByRole('region', { name: /Orchestrator pane/ });
    view.style.height = `${view.offsetHeight + 0.125}px`;
    await new Promise(resolve =>
      requestAnimationFrame(() => setTimeout(resolve, 250))
    );
    await expect(opens).toBe(4);
    await expect(closes).toBe(3);
    await userEvent.click(canvas.getByLabelText(/Fit to viewer/));
    await waitFor(() => expect(opens).toBe(5));
    await userEvent.click(canvas.getByLabelText('Collapse console'));
    await waitFor(() => expect(closes).toBe(5));
  },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Fallback = {
  render: () =>
    html`<${PaneSnapshot} id="main" item=${{ state: 'working' }} />`,
  beforeEach: () => {
    localStorage.removeItem('vespiary.console.person_story.main');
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
      localStorage.removeItem('vespiary.console.person_story.main');
      Object.assign(api, { get, stream });
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Expand console'));
    await canvas.findByText('TOKEN=[redacted]');
    const box = await canvas.findByRole('region', {
      name: 'Orchestrator pane (read-only) main',
    });
    await expect(box).toHaveTextContent('TOKEN=[redacted]');
    const range = document.createRange();
    range.selectNodeContents(canvas.getByText('TOKEN=[redacted]'));
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const button = await canvas.findByLabelText('Copy selection');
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

/** One orchestrator in each state, by its name. */
const STATES = {
  main: 'idle',
  web: 'working',
  docs: 'needs_login',
  infra: 'stale',
  night: 'stopped',
};
const names = Object.keys(STATES);
/** @param {boolean} expanded - Render all five disclosures open */
const cards = expanded => ({
  beforeEach: () => {
    const real = api.stream;
    for (const id of names) {
      localStorage.setItem(
        `vespiary.console.person_story.${id}`,
        expanded ? 'open' : 'closed'
      );
    }
    api.stream = () => {
      const source = Object.assign(new EventTarget(), { close() {} });
      queueMicrotask(() =>
        source.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ keep: 0, columns: 100, lines: idle }),
          })
        )
      );
      return /** @type {EventSource} */ (source);
    };
    return () => {
      api.stream = real;
      for (const id of names) {
        localStorage.removeItem(`vespiary.console.person_story.${id}`);
      }
    };
  },
  render: () =>
    html`<div class="stack">
      ${Object.entries(STATES).map(([name, state]) => html`<${PaneSnapshot} id=${name} item=${{ state, model: 'Claude Sonnet 5.5' }} />`)}
    </div>`,
});
export const Collapsed = cards(false);
export const Expanded = cards(true);
/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Paused = {
  ...cards(true),
  render: () =>
    html`<${PaneSnapshot}
      id="main"
      item=${{ state: 'idle', model: 'Claude Sonnet 5.5' }}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/Claude Code/);
    await userEvent.click(canvas.getByLabelText('Live – pause live updates'));
    await expect(
      canvas.getByLabelText('Paused – resume live updates')
    ).toHaveTextContent('Paused');
  },
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>} */
export const Blocked = {
  ...cards(false),
  render: () =>
    html`<${PaneSnapshot}
      id="infra"
      item=${{ state: 'stale', doctor: { blocked: true, blockedReason: 'draft in prompt' } }}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/draft in prompt/)).toBeVisible();
    await expect(
      canvas.getByText('vespiary orchestrators attach infra')
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy attach command' })
    ).toBeEnabled();
  },
};
