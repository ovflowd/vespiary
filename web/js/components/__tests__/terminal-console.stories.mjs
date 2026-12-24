import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { LIVE_RETRY_MS } from '../../lib/constants.mjs';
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
/** @type {EventTarget & { readyState: number }} */
let connection;
/** @param {string} line - The whole screen */
const show = line =>
  connection.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({ keep: 0, lines: [line] }),
    })
  );
/** The server does not stream the console, now or at all. */
const refuse = () => {
  connection.readyState = 2;
  connection.dispatchEvent(new Event('error'));
};

/** @type {Map<number, () => void>} */
const retries = new Map();
/** Lets the pause before the next attempt pass. */
const retry = () => {
  const waiting = [...retries.values()];
  retries.clear();
  for (const run of waiting) {
    run();
  }
};

/**
 * The console keeps its screen until a lost connection is back, also when it
 * was paused meanwhile. It gives up after a few refusals in a row.
 * @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>}
 */
export const Reconnects = {
  render: Live.render,
  beforeEach: () => {
    const key = 'vespiary.console.person_story.main';
    localStorage.setItem(key, 'open');
    const { stream } = api;
    const { setTimeout, clearTimeout } = window;
    opens = 0;
    retries.clear();
    Object.assign(globalThis, {
      /** @type {(run: () => void, ms?: number) => number} */
      setTimeout(run, ms) {
        if (ms !== LIVE_RETRY_MS) {
          return setTimeout(run, ms);
        }
        // Negative, so it is never the browser's.
        const id = -1 - retries.size;
        retries.set(id, run);
        return id;
      },
      /** @param {number} id - Timer */
      clearTimeout(id) {
        if (!retries.delete(id)) {
          clearTimeout(id);
        }
      },
    });
    api.stream = () => {
      opens++;
      connection = Object.assign(new EventTarget(), {
        readyState: 0,
        close() {},
      });
      return /** @type {EventSource} */ (connection);
    };
    return () => {
      localStorage.removeItem(key);
      api.stream = stream;
      Object.assign(globalThis, { setTimeout, clearTimeout });
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(opens).toBe(1));
    await expect(canvas.getByText('Reconnecting…')).toBeVisible();
    connection.dispatchEvent(new Event('error'));
    connection.dispatchEvent(new Event('open'));
    show('Before the restart');
    await canvas.findByText('Before the restart');
    await expect(canvas.getByText('Live')).toBeVisible();

    connection.dispatchEvent(new Event('error'));
    await canvas.findByText('Reconnecting…');
    await expect(canvas.getByText('Before the restart')).toBeVisible();
    connection.dispatchEvent(new Event('open'));
    show('After the restart');
    await canvas.findByText('After the restart');
    await expect(canvas.getByText('Live')).toBeVisible();
    await expect(opens).toBe(1);

    await userEvent.click(canvas.getByLabelText('Live – pause live updates'));
    await userEvent.click(
      canvas.getByLabelText('Paused – resume live updates')
    );
    await waitFor(() => expect(opens).toBe(2));
    await canvas.findByText('Reconnecting…');
    await expect(canvas.getByText('After the restart')).toBeVisible();
    // The daemon is back, its orchestrator is not.
    refuse();
    retry();
    await expect(opens).toBe(3);
    show('Resumed');
    await canvas.findByText('Resumed');
    await expect(canvas.getByText('Live')).toBeVisible();

    refuse();
    await userEvent.click(canvas.getByLabelText('Collapse console'));
    await waitFor(() => expect(retries.size).toBe(0));
    await expect(opens).toBe(3);

    await userEvent.click(canvas.getByLabelText('Expand console'));
    await waitFor(() => expect(opens).toBe(4));
    refuse();
    retry();
    show('Once more');
    for (let attempts = 6; attempts <= 11; attempts++) {
      refuse();
      retry();
      await expect(opens).toBe(attempts);
    }
    refuse();
    await canvas.findByText('Retry live');
  },
};
/**
 * One that is refused before it showed anything leaves live updates at once.
 * @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>}
 */
export const Refused = {
  ...Reconnects,
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(opens).toBe(1));
    refuse();
    await within(canvasElement).findByText('Retry live');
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
/** How wide the phone of an orchestrator of `STATES` is. */
const phones = /** @type {const} */ ({ main: 390, web: 360, infra: 320 });
/**
 * Lost connections on phones as wide as each: the badge stays text, beside the
 * buttons or on the line above them.
 * @type {import('@storybook/preact-vite').StoryObj<typeof TerminalConsole>}
 */
export const OnPhones = {
  beforeEach: () => {
    const restore = cards(true).beforeEach();
    const { stream } = api;
    api.stream = path => {
      const source = /** @type {EventSource} */ (stream(path));
      setTimeout(() => source.dispatchEvent(new Event('error')));
      return source;
    };
    return restore;
  },
  render: () =>
    html`<div class="stack">
      ${Object.entries(phones).map(([id, width]) => html`<div style=${{ width: `${width - 32}px` }}><${PaneSnapshot} id=${id} item=${{ state: STATES[/** @type {keyof typeof phones} */ (id)] }} /></div>`)}
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getAllByText('Reconnecting…')).toHaveLength(3)
    );
    for (const badge of canvas.getAllByText('Reconnecting…')) {
      const tools = badge.closest('.console-tools');
      const buttons = tools?.querySelector('.console-buttons');
      if (!tools || !buttons) {
        throw new Error('Missing toolbar');
      }
      const box = badge.getBoundingClientRect();
      const group = buttons.getBoundingClientRect();
      const { left } = tools.getBoundingClientRect();
      await expect(box.left).toBeGreaterThanOrEqual(left);
      await expect(group.left).toBeGreaterThanOrEqual(left);
      await expect(box.height).toBeLessThan(group.height);
      const apart = box.right <= group.left || box.bottom <= group.top;
      await expect(apart).toBe(true);
    }
  },
};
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
