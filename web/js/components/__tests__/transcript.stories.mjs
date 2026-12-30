import { useEffect, useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { transcriptRows } from '../../lib/transcript.mjs';
import { LogPanel } from '../../pages/job/log-view.mjs';
import { HighlightedCode } from '../markdown/code.mjs';
import { Transcript } from '../transcript.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const message =
  '{"type":"item.completed","item":{"type":"agent_message","text":"Checking **the build**."}}';
const command = {
  type: 'command_execution',
  id: 'cmd',
  command: "/bin/bash -lc 'npm test'",
};
const start = JSON.stringify({ type: 'item.started', item: command });

/**
 * @param {{output:string,code:number,live:boolean,script?:string,stderr?:string}} props - Command scenario
 * @returns {Markup} Output panel
 */
const Example = ({ output, code, live, script, stderr }) => {
  const [done, setDone] = useState(!live);
  useEffect(() => {
    const timer = setTimeout(() => setDone(true), 1500);
    return () => clearTimeout(timer);
  }, []);
  const end = JSON.stringify({
    type: 'item.completed',
    item: {
      ...command,
      command: script ?? command.command,
      stderr,
      exit_code: code,
      duration_ms: 345,
      aggregated_output: output,
    },
  });
  const text = [message, start, done ? end : ''].join('\n');
  return html`<${LogPanel}
    kind="output"
    text=${text}
    rows=${transcriptRows('codex')(text, true)}
    status=${live ? 'Following live…' : 'Last 1000 lines'}
  />`;
};

/** @type {Meta<typeof Example>} */
export default {
  title: 'Data/Transcript',
  component: Example,
  subcomponents: { Transcript, HighlightedCode },
  args: { output: 'All tests passed.', code: 0, live: false },
};
/** @type {StoryObj<typeof Example>} */
export const Collapsed = {};
/** @type {StoryObj<typeof Example>} */
export const Short = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByText('npm test', { selector: 'summary code' })
    );
    await expect(canvas.getByText('All tests passed.')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy command' })
    ).toBeVisible();
  },
};
const commands = [
  ['TOKEN=alpha,beta npm test', 'TOKEN=[redacted] npm test'],
  ...[
    'Authorization',
    'Proxy-Authorization',
    'X-API-Key',
    'Cookie',
    'PRIVATE-TOKEN',
  ].flatMap(name => [
    [`curl -H "${name}: canary" url`, `curl -H "${name}: [redacted]" url`],
    [`curl -H${name}:canary url`, `curl -H${name}:[redacted] url`],
    [`curl -H ${name}:\\ canary url`, `curl -H ${name}:[redacted] url`],
    [`curl -H "${name}: "canary url`, `curl -H "${name}: "[redacted] url`],
    [`curl -H ${name}:canary url`, `curl -H ${name}:[redacted] url`],
    [`curl -H ${name}:'private value' url`, `curl -H ${name}:[redacted] url`],
  ]),
  [
    `curl --header='Auth'ori\\zation:one\\ two url`,
    `curl --header='Auth'ori\\zation:[redacted] url`,
  ],
  ['echo "ordinary: value" && npm test', 'echo "ordinary: value" && npm test'],
  ['Cookie: a=one; b=two', 'Cookie: [redacted]'],
  ["curl -H 'Cookie: a=one; b=two' url", "curl -H 'Cookie: [redacted]' url"],
];

/** @type {StoryObj<typeof Example>} */
export const RedactedCommands = {
  render: () =>
    html`<${Transcript}
      rows=${commands.map(([text], key) => ({ kind: 'command', key, text, status: 'exit 0' }))}
    />`,
  play: async ({ canvasElement }) => {
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      for (const [index, [, expected]] of commands.entries()) {
        const row = /** @type {HTMLElement} */ (
          canvasElement.querySelectorAll('.command')[index]
        );
        const canvas = within(row);
        const summary = /** @type {HTMLElement} */ (
          row.querySelector('summary')
        );
        await expect(summary).not.toHaveTextContent('canary');
        await userEvent.click(summary);
        await expect(row.querySelector('.snippet code')?.textContent).toBe(
          expected
        );
        await userEvent.click(
          canvas.getByRole('button', {
            name: 'Copy command',
          })
        );
        await expect(copy.mock.calls[index]).toEqual([expected]);
      }
    } finally {
      copy.mockRestore();
    }
  },
};
/** @type {StoryObj<typeof Example>} */
export const Raw = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Raw'));
    await expect(canvas.getByText(/item.completed/u)).toBeVisible();
  },
};
/** @type {StoryObj<typeof Example>} */
export const Long = {
  args: { output: `${'passing test\n'.repeat(500)}Complete` },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByText('npm test', { selector: 'summary code' })
    );
    const toggle = canvas.getByText('Show all (501 lines)');
    await userEvent.click(toggle);
    await expect(canvas.getByText(/Complete/u)).toBeVisible();
    await userEvent.click(canvas.getByText('Show less'));
  },
};
/** @type {StoryObj<typeof Example>} */
export const FailedCommand = {
  args: {
    code: 1,
    output: 'Running tests\nExpected 42, received 0.',
    stderr: 'Expected 42, received 0.',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByText('npm test', { selector: 'summary code' })
    );
    await expect(canvas.getByText('Expected 42, received 0.')).toBeVisible();
  },
};
/** @type {StoryObj<typeof Example>} */
export const LongCommand = {
  args: {
    script: `export GIT_CONFIG_COUNT=1; cd repo && env MODE=test npm test ${'path/'.repeat(60)}\necho done`,
    output: 'a'.repeat(3500),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText(/^npm test path/u));
    await expect(canvas.getByText('Env')).toBeVisible();
    await expect(canvas.getByText(/echo done/u)).toBeVisible();
    const toggle = await canvas.findByText('Show all (1 line)');
    await expect(toggle).toBeVisible();
    const region = canvas.getByRole('region', { name: 'Agent output' });
    await expect(region.scrollWidth).toBe(region.clientWidth);
  },
};
/** @type {StoryObj<typeof Example>} */
export const Live = { args: { live: true } };

/** @type {StoryObj<typeof Example>} */
export const Claude = {
  render: () => {
    const text = [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Checking files.' },
            {
              type: 'tool_use',
              name: 'Bash',
              id: 'list',
              input: { command: 'ls' },
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'list', content: 'app.js' },
          ],
        },
      },
      { type: 'result', subtype: 'error_max_turns' },
    ]
      .map(event => JSON.stringify(event))
      .join('\n');
    return html`<${LogPanel}
      kind="output"
      text=${text}
      rows=${transcriptRows('claude')(text, true)}
      status="Last 1000 lines"
    />`;
  },
};

const DIFF = `diff --git a/example.sh b/example.sh
--- a/example.sh
+++ b/example.sh
@@ -1 +1 @@
-echo old
+echo "<img src=x>"`;

/** @type {StoryObj<typeof Example>} */
export const HighlightedCommand = {
  args: {
    script: 'git diff -- "example.sh"',
    output: `${DIFF}
Warning: sample stderr`,
    stderr: 'Warning: sample stderr',
  },
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(
      canvas.getByText(/^git diff/u, { selector: 'summary code' })
    );
    const script = canvasElement.querySelector('.snippet code');
    const output = canvasElement.querySelector('.command-output pre');
    await waitFor(() => {
      expect(script?.querySelector('.hljs-string')).toHaveTextContent(
        '"example.sh"'
      );
      expect(output?.querySelector('.hljs-addition')).toHaveTextContent(
        '+echo "<img src=x>"'
      );
      expect(output?.querySelector('.hljs-deletion')).toHaveTextContent(
        '-echo old'
      );
    });
    const added = output?.querySelector('.hljs-addition');
    const removed = output?.querySelector('.hljs-deletion');
    if (added && removed && output) {
      expect(getComputedStyle(added).color).not.toBe(
        getComputedStyle(removed).color
      );
      expect(getComputedStyle(added).color).not.toBe(
        getComputedStyle(output).color
      );
      expect(getComputedStyle(removed).color).not.toBe(
        getComputedStyle(output).color
      );
    }
    expect(output?.textContent).toBe(`${DIFF}
Warning: sample stderr`);
    expect(output?.querySelector('img')).toBeNull();
    expect(output?.querySelector('.command-error')).toHaveTextContent(
      'Warning: sample stderr'
    );
  },
};

const WARNING = 'warning: LF will be replaced by CRLF';

/**
 * Opens the command and checks that its diff has colors after the warning.
 * @param {{ canvas: any, canvasElement: HTMLElement }} context - The story
 */
const expectDiffAfterWarning = async ({ canvas, canvasElement }) => {
  await userEvent.click(
    canvas.getByText('npm test', { selector: 'summary code' })
  );
  const output = canvasElement.querySelector('.command-output pre');
  await waitFor(() =>
    expect(output?.querySelector('.hljs-deletion')).toHaveTextContent(
      '-echo old'
    )
  );
  expect(output?.textContent).toBe(`${WARNING}\n${DIFF}`);
};

/** @type {StoryObj<typeof Example>} */
export const DiffAfterWarning = {
  args: { output: `${WARNING}\n${DIFF}`, stderr: WARNING },
  play: expectDiffAfterWarning,
};

/** @type {StoryObj<typeof Example>} */
export const DiffAfterMixedWarning = {
  args: { output: `${WARNING}\n${DIFF}` },
  play: expectDiffAfterWarning,
};

/** @type {StoryObj<typeof Example>} */
export const LargeDiff = {
  args: {
    output: `${DIFF}
${'+echo updated\n'.repeat(1100)}`,
  },
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(
      canvas.getByText('npm test', { selector: 'summary code' })
    );
    const preview = canvasElement.querySelector('.command-output pre');
    await waitFor(() =>
      expect(preview?.querySelector('.hljs-deletion')).toBeTruthy()
    );
    await userEvent.click(canvas.getByRole('button', { name: /Show all/u }));
    expect(preview?.querySelector('.hljs-deletion')).toBeNull();
    expect(preview?.textContent).toBe(LargeDiff.args?.output);
  },
};

/** @type {StoryObj<typeof Example>} */
export const DiffWithoutTranscript = {
  render: () =>
    html`<${LogPanel}
      kind="output"
      text=${DIFF}
      status="Finished"
      live=${false}
    />`,
  play: async ({ canvas }) => {
    const output = canvas.getByRole('region', { name: 'Agent output' });
    await waitFor(() =>
      expect(output.querySelector('.hljs-addition')).toBeTruthy()
    );
    expect(output.textContent).toBe(DIFF);
  },
};

const JOB = 'j_0123456789abcdefghijkl';

/** @type {StoryObj<typeof Example>} */
export const DiffWithLinks = {
  render: () =>
    html`<${LogPanel}
      kind="output"
      text=${`${DIFF}\n+echo "from ${JOB}"\n${'+echo https://example.com/build\n'.repeat(80)}`}
      status="Finished"
      live=${false}
    />`,
  play: async ({ canvas }) => {
    const output = canvas.getByRole('region', { name: 'Agent output' });
    await waitFor(() =>
      expect(output.querySelector('.hljs-addition')).toBeTruthy()
    );
    await expect(within(output).getByRole('link', { name: JOB })).toBeVisible();
    await expect(within(output).getAllByRole('link')).toHaveLength(64);
  },
};
