import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CliCommands } from '../cli-commands.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { FilterChips } from '../filter-chips.mjs';
import { Icon } from '../icons.mjs';
import { FilterBar } from '../list-controls.mjs';
import { Badge } from '../ui/badge.mjs';
import { PageHeader } from '../ui/page-header.mjs';
import { SectionHeader } from '../ui/section-header.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof PageHeader>} */
export default {
  title: 'Layout/PageHeader',
  component: PageHeader,
  args: { title: 'Queue' },
};

/** @type {StoryObj<typeof PageHeader>} */
export const TitleOnly = {};

/** @type {StoryObj<typeof PageHeader>} */
export const WithDescription = {
  args: {
    description: 'Jobs waiting for a node, the ones running, and the history.',
  },
};

/** @type {StoryObj<typeof PageHeader>} */
export const WithActions = {
  render: args =>
    html`<${PageHeader} ...${args}>
      <button type="button">Refresh</button>
      <button type="button" class="primary">Queue a job</button>
    <//>`,
  args: { description: 'Jobs waiting for a node.' },
};

/** @type {StoryObj<typeof PageHeader>} */
export const ControlRows = {
  render: () =>
    html`<div class="stack">
      <${PageHeader} title="Models">
        <${CliCommands} commands=${['vespiary models ls']} />
        <button type="button" class="primary">Pull model</button>
        <button type="button">Browse</button>
      <//>
      <${SectionHeader} description="Manage people">
        <button type="button">Invite a person</button>
        <button type="button" class="primary">Add person</button>
      <//>
      <div class="row control-row" data-size="small">
        <${Badge} tone="ok">Active<//>
        <${Badge} detail="An owner must approve each candidate."
          >Per-entry approval<//
        >
        <button type="button">Pause</button>
      </div>
      <${FilterBar} label="Memory filters">
        <div class="field">
          <span class="label">Scope</span>
          <${FilterChips}
            label="Scope"
            chips=${[
              { value: 'all', label: 'All' },
              { value: 'project', label: 'Project' },
            ]}
            value="all"
            onChange=${() => {}}
          />
        </div>
        <${SelectField}
          label="Status"
          value="Active"
          options=${['Active', 'Pending']}
          onChange=${() => {}}
        />
        <button type="button" class="small">Clear</button>
      <//>
      <div class="row control-row" data-size="large">
        <${Badge}>Available<//>
        <button type="button" class="primary">Install</button>
      </div>
    </div>`,
  play: async ({ canvasElement }) => {
    const rows = canvasElement.querySelectorAll('.control-row, .filters');
    await expect(rows).toHaveLength(5);
    const sizes = new Set();
    for (const row of rows) {
      const controls = row.querySelectorAll(
        ':scope > button:not(.badge), select, .filter-chip'
      );
      // A phone folds the filters away, a desktop has no button for that.
      const heights = Array.from(controls)
        .filter(item => item.checkVisibility())
        .map(item => item.getBoundingClientRect().height);
      await expect(heights.length).toBeGreaterThan(0);
      await expect(new Set(heights).size).toBe(1);
      sizes.add(heights[0]);
    }
    await expect(sizes.size).toBe(3);
  },
};

/** A small button is as high as the main one beside it, at the top of a page
 * and of a tab.
 * @type {StoryObj<typeof PageHeader>} */
export const OneHeight = {
  render: () =>
    html`<${PageHeader}
        title="Follow-ups"
        description="Defects that code reviews found and that no change fixed yet. Agents work through them. You decide only what they cannot."
      >
        <button type="button" class="small">Refresh</button>
      <//>
      <${SectionHeader}>
        <button type="button" class="small primary">Add account</button>
      <//>
      <${SectionHeader}>
        <button type="button" class="primary">Import project</button>
      <//>`,
  play: async ({ canvas }) => {
    const [refresh, ...rest] = canvas
      .getAllByRole('button')
      .map(button => button.getBoundingClientRect());
    for (const box of rest) {
      await expect(box.height).toBe(refresh.height);
    }
    // A long description wraps beside the actions, not above them.
    if (window.innerWidth > 900) {
      const title = canvas.getByRole('heading').getBoundingClientRect();
      const text = canvas.getByText(/^Defects/).getBoundingClientRect();
      await expect(refresh.top).toBeLessThan(text.bottom);
      await expect(refresh.bottom).toBeGreaterThan(title.top);
      await expect(refresh.left).toBeGreaterThan(text.left);
    }
  },
};

/** An icon button does not make the top of a page taller, also for a finger.
 * @type {StoryObj<typeof PageHeader>} */
export const WithIconButton = {
  render: () =>
    html`<${PageHeader} title="Requests">
      <button type="button" class="primary">Message the orchestrator</button>
      <button type="button" class="icon" aria-label="More">
        <${Icon} name="more" />
      </button>
    <//>`,
  play: async ({ canvas }) => {
    for (const button of canvas.getAllByRole('button')) {
      await expect(button.getBoundingClientRect().height).toBeCloseTo(38.4, 1);
    }
  },
};
