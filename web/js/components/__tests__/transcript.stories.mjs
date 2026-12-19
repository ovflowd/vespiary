import { useEffect, useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { transcriptRows } from '../../lib/transcript.mjs';
import { LogPanel } from '../../pages/job/log-view.mjs';
import { Transcript } from '../transcript.mjs';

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
 * @param {{output:string,code:number,live:boolean}} props - Command scenario
 * @returns {import('../../types.d.ts').Markup} Output panel
 */
const Example = ({ output, code, live }) => {
  const [done, setDone] = useState(!live);
  useEffect(() => {
    const timer = setTimeout(() => setDone(true), 1500);
    return () => clearTimeout(timer);
  }, []);
  const end = JSON.stringify({
    type: 'item.completed',
    item: {
      ...command,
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
  subcomponents: { Transcript },
  args: { output: 'All tests passed.', code: 0, live: false },
};
/** @type {StoryObj<typeof Example>} */
export const Short = {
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
    await userEvent.click(canvas.getByText('npm test'));
    await userEvent.click(canvas.getByText('Show all'));
    await expect(canvas.getByText(/Complete/u)).toBeVisible();
  },
};
/** @type {StoryObj<typeof Example>} */
export const FailedCommand = {
  args: { code: 1, output: 'Expected 42, received 0.' },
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
