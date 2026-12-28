import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, mocked, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { AgentLabel } from '../agent-label.mjs';

/** @import { VNode } from 'preact' */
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
      defaults: { lastRuns: [{ accountId: null, model: agent.model }] },
    });
    return () => get.mockRestore();
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const CopyModel = {
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: /6.3 Astra/ });
    await expect(button).toHaveAccessibleName('6.3 Astra Copy model ID');
    await expect(button).toHaveAccessibleDescription(
      'OpenAI Codex · gpt-6.3-astra · team-west Effort: high'
    );
    await expect(canvas.getAllByRole('tooltip', { hidden: true })).toHaveLength(
      1
    );
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      await userEvent.click(button);
      await expect(copy).toHaveBeenCalledWith(agent.model);
      await expect(button).toHaveTextContent('Copied');
      await expect(canvas.getByRole('tooltip')).toBeVisible();
      await userEvent.unhover(button);
      await waitFor(() => expect(canvas.queryByRole('tooltip')).toBeNull());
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
        ['local', 'custom-v2'],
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
    const first = canvas.getByRole('button', { name: /6.3 Astra/ });
    const second = canvas.getByRole('button', { name: /Opus 4.7/ });
    const icon = /** @type {SVGSVGElement} */ (first.querySelector('svg'));
    await userEvent.hover(icon);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      /^OpenAI Codex · gpt-6.3-astra$/u
    );
    await userEvent.hover(second);
    await expect(canvas.getAllByRole('tooltip')).toHaveLength(1);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      'Claude Code · claude-opus-4-7'
    );
    await userEvent.unhover(second);
    await waitFor(() => expect(canvas.queryByRole('tooltip')).toBeNull());
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const ProviderDefault = {
  args: { agent: { ...agent, model: null } },
  play: async ({ canvas }) => {
    const label = await canvas.findByText('Default (6.3 Astra)');
    await expect(label).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvas.queryByText('high')).toBeNull();
    await userEvent.hover(label);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(
      'As in its last run'
    );
    await expect(canvas.getByRole('tooltip')).toHaveTextContent('Effort: high');
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('tooltip')).toBeNull();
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
    const text = canvas.getByText(/openai\/custom-research/, {
      selector: '.agent-model',
    });
    await expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
    await expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
    await expect(button.clientHeight).toBeLessThan(30);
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
    const icons = Array.from(
      canvasElement.querySelectorAll('.job-agent .integration-icon')
    );
    await expect(icons).toHaveLength(3);
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const positions = icons.map(icon => icon.getBoundingClientRect().left);
    await expect(new Set(positions).size).toBe(1);
    await expect(icons[0].getBoundingClientRect().width / rem).toBeCloseTo(1.5);
    const heights = Array.from(
      canvasElement.querySelectorAll('tbody tr'),
      row => row.getBoundingClientRect().height
    );
    // The last row has no line under it.
    await expect(
      Math.max(...heights) - Math.min(...heights)
    ).toBeLessThanOrEqual(1);
    await expect(canvas.getAllByRole('link', { name: 'app' })).toHaveLength(3);
    const text = canvas.getByText(/custom\/research/, {
      selector: '.agent-model',
    });
    await expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
    await expect(
      canvasElement.querySelectorAll('.job-agent [role="tooltip"]')
    ).toHaveLength(3);
  },
};

/** @type {StoryObj<typeof AgentLabel>} */
export const JobRowDetails = {
  render: () => {
    const reference = {
      id: 'j_reference',
      type: 'references',
      title: 'Research results',
      at: 1,
    };
    return html`<${JobsTable}
      active
      list=${[
        {
          id: 'j_fix',
          title: 'A long job title '.repeat(16),
          provider: 'codex',
          state: 'running',
          attempts: 1,
          maxAttempts: 3,
          priority: 1,
          createdAt: 1,
          metadata: { reviewRound: 0 },
          relations: [
            reference,
            reference,
            { id: 'j_source', type: 'fixOf', title: 'Original job', at: 1 },
          ],
        },
      ]}
      projects=${[]}
      reload=${() => {}}
    />`;
  },
  play: async ({ canvas, canvasElement }) => {
    const cell = canvasElement.querySelector('.job-title');
    await expect(cell?.children).toHaveLength(2);
    const title = cell?.querySelector('.job-line a');
    const meta = cell?.querySelector('.queue-job-meta');
    for (const line of [title, meta]) {
      if (!line) {
        throw new Error('Missing job line');
      }
      // A phone's list gives the title two lines, everything else has one.
      const lines = line === title && innerWidth < 600 ? 2.5 : 1.5;
      await expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(
        lines * Number.parseFloat(getComputedStyle(line).lineHeight)
      );
    }
    const fix = canvas.getByRole('link', { name: /^Fix$/ });
    await expect(fix).toHaveAccessibleDescription(/Original job/);
    await expect(canvas.getByText('2/3')).toBeVisible();
    const more = canvas.getByRole('button', {
      name: 'Show 1 more job details',
    });
    more.focus();
    await userEvent.keyboard('{Enter}');
    await expect(
      canvas.getByRole('link', { name: 'Research results' })
    ).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect(more).toHaveFocus();
  },
};

/**
 * A different job takes the same row without the pointer moving.
 * @returns {VNode} Markup for the agent label.
 */
const RefreshingRow = () => {
  const [id, setId] = useState('j_first');
  return html`<div class="row">
    <${AgentLabel} agent=${{ ...agent, id }} />
    <button type="button" onClick=${() => setId('j_next')}>Refresh</button>
  </div>`;
};

/** @type {StoryObj<typeof AgentLabel>} */
export const LiveRefresh = {
  render: () => html`<${RefreshingRow} />`,
  play: async ({ canvas }) => {
    const first = canvas.getByRole('button', { name: /6.3 Astra/ });
    await userEvent.hover(first);
    await expect(canvas.getByRole('tooltip')).toBeVisible();
    canvas.getByRole('button', { name: 'Refresh' }).click();
    await waitFor(() => expect(first).not.toBeInTheDocument());
    const next = canvas.getByRole('button', { name: /6.3 Astra/ });
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.tab({ shift: true });
    next.focus();
    await waitFor(() =>
      expect(canvas.getByRole('tooltip')).toHaveTextContent(agent.model)
    );
    next.blur();
    await waitFor(() => expect(canvas.queryByRole('tooltip')).toBeNull());
  },
};
