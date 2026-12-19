import { expect, spyOn, userEvent, mocked } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { AgentLabel } from '../agent-label.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const agent = {
  provider: 'codex',
  model: 'gpt-6.3-astra',
  accountId: 'team-west',
  effort: 'high',
};

/** @type {Meta<typeof AgentLabel>} */
export default {
  title: 'Components/AgentLabel',
  component: AgentLabel,
  args: { agent },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      models: [
        { name: agent.model, label: 'GPT 6.3 Astra' },
        { name: 'claude-opus-5', label: 'Claude Opus Five' },
        { name: 'custom-v2', label: 'Studio Pro' },
      ],
    });
    return () => get.mockRestore();
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const CopyModel = {
  play: async ({ canvas }) => {
    const icon = canvas.getByRole('img', { name: 'OpenAI Codex' });
    await expect(icon).toHaveAccessibleDescription('OpenAI Codex · team-west');
    const button = canvas.getByRole('button', { name: /6.3 Astra/ });
    await expect(button).toHaveAccessibleDescription(agent.model);
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      await userEvent.click(button);
      await expect(copy).toHaveBeenCalledWith(agent.model);
      await expect(button).toHaveTextContent('Copied');
    } finally {
      copy.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const MixedFleet = {
  render: () =>
    html`<div class="stack">
      ${[
        ['codex', agent.model],
        ['claude', 'claude-opus-4-7'],
        ['grok', 'Grok Code Fast'],
        ['copilot', 'custom-v2'],
        ['opencode', 'openai/gpt-6.3-astra'],
        ['perplexity', 'Sonar Pro'],
        ['ollama', 'qwen3:8b'],
        ['mlx', 'local/model'],
        ['other', 'custom-v2'],
      ].map(
        ([provider, model]) =>
          html`<div><${AgentLabel} agent=${{ provider, model }} /></div>`
      )}
    </div>`,
  play: async ({ canvas }) => {
    const buttons = await canvas.findAllByRole('button', {
      name: /Studio Pro/,
    });
    await expect(buttons).toHaveLength(2);
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const ProviderDefault = {
  args: { agent: { ...agent, model: null } },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('default')).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvas.queryByText('high')).toBeNull();
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const Efforts = {
  render: () =>
    html`<div class="stack small">
      ${['low', 'medium', 'high', 'xhigh', 'max'].map(effort => html`<div><${AgentLabel} agent=${{ provider: 'claude', model: 'claude-opus-5', effort }} /></div>`)}
    </div>`,
  play: async ({ canvas }) => {
    const models = await canvas.findAllByRole('button', { name: /Opus Five/ });
    await expect(models).toHaveLength(5);
    const calls = mocked(api.get).mock.calls.filter(
      ([url]) => url === '/providers/claude/models'
    );
    await expect(calls).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const LongModel = {
  args: {
    agent: {
      ...agent,
      model:
        'openai/custom-research-model-preview-extended-context-release-2026-10-12',
    },
  },
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button');
    await expect(button.scrollWidth).toBeGreaterThan(button.clientWidth);
    await expect(getComputedStyle(button).textOverflow).toBe('ellipsis');
    await expect(button.parentElement?.clientHeight).toBeLessThan(30);
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const JobRows = {
  render: () => {
    const project = {
      id: 'p_app',
      name: 'app',
      sourceKind: 'git',
      source: 'git@github.com:example/app.git',
    };
    const list = [
      agent,
      {
        provider: 'claude',
        model: null,
        effort: 'low',
        metadata: { model: 'claude-opus-5' },
      },
      {
        provider: 'mlx',
        model:
          'custom/research-model-preview-extended-context-release-2026-10-12',
      },
    ].map((item, i) => ({
      ...item,
      id: `j_${i}`,
      projectId: project.id,
      title: 'Build',
      state: 'queued',
      createdAt: Date.now(),
      attempts: 0,
      maxAttempts: 1,
      position: i + 1,
    }));
    return html`<${JobsTable}
      active
      list=${list}
      projects=${[project]}
      reload=${() => {}}
    />`;
  },
  play: async ({ canvas, canvasElement }) => {
    const icons = Array.from(canvasElement.querySelectorAll('.job-agent svg'));
    await expect(icons).toHaveLength(3);
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const positions = icons.map(icon => icon.getBoundingClientRect().left);
    await expect(new Set(positions).size).toBe(1);
    await expect(icons[0].getBoundingClientRect().width / rem).toBeCloseTo(1.1);
    const heights = Array.from(
      canvasElement.querySelectorAll('tbody tr'),
      row => row.getBoundingClientRect().height
    );
    await expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);
    await expect(canvas.getAllByRole('link', { name: 'app' })).toHaveLength(3);
    const button = canvas.getByRole('button', { name: /custom\/research/ });
    await expect(button.scrollWidth).toBeGreaterThan(button.clientWidth);
  },
};
