import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';
import { z } from 'zod';

import { gitPolicySchema } from '../../../../src/config/sections/git-policy.mjs';
import { mergeQueueSchema } from '../../../../src/config/sections/merge-queue.mjs';
import { api } from '../../lib/api.mjs';
import { fieldValue, putField } from '../../lib/draft-store.mjs';
import { html } from '../../lib/html.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { ProjectPolicy } from '../../pages/settings/merge-project.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { GitPolicy } from '../git-policy.mjs';
import { SchemaForm } from '../schema-form.mjs';
import { Card } from '../ui/card.mjs';

/** @import { VNode } from 'preact' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const defaults = gitPolicySchema.parse({});
const inputSchema = z.toJSONSchema(gitPolicySchema, { io: 'input' });
const queueDefaults = mergeQueueSchema.parse({});
const queueSchema = z.toJSONSchema(mergeQueueSchema, { io: 'input' });

/**
 * @param {{initial?:Record<string,any>}} props - Project overrides
 * @returns {VNode} Markup for the git policy.
 */
const Policy = ({ initial = {} }) => {
  const [value, set] = useState(JSON.stringify(initial, null, 2));
  return html`<${GitPolicy}
    project="docs"
    value=${value}
    onInput=${set}
    schema=${inputSchema}
    defaults=${defaults}
    onInvalid=${() => {}}
  />`;
};

/** @type {Meta<typeof GitPolicy>} */
export default {
  title: 'Settings/GitPolicy',
  component: GitPolicy,
  render: () => html`<${Policy} />`,
};

/** @type {StoryObj<typeof GitPolicy>} */
export const Inherited = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const keys = Object.entries(inputSchema.properties ?? {}).flatMap(
      ([name, field]) =>
        typeof field === 'object' && field.properties
          ? Object.keys(field.properties).map(child => `${name}.${child}`)
          : [name]
    );
    const names = keys.map(key => settingName(`gitPolicy.${key}`));
    for (const name of new Set(names)) {
      const rows = canvas.getAllByRole('group', { name });
      await expect(rows).toHaveLength(
        names.filter(other => other === name).length
      );
    }
    // Nothing is marked until it differs from the global defaults.
    await expect(canvas.queryByText('Changed')).toBeNull();
    await expect(canvasElement.textContent).not.toContain('gitPolicy.');
    const draft = canvas.getByRole('switch', { name: 'Open as a draft' });
    // Switched back, the project keeps its own value until it is reset.
    await userEvent.click(draft);
    await userEvent.click(draft);
    await expect(draft).not.toBeChecked();
    await expect(canvas.getByText('1 changed')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset Open as a draft' })
    );
    await expect(canvas.queryByText('Changed')).toBeNull();
    await expect(canvas.queryByText('1 changed')).toBeNull();
    await userEvent.click(draft);
    await expect(draft).toBeChecked();
    await expect(draft).toHaveFocus();
    await expect(canvas.getByText('Changed')).toBeVisible();
    await expect(canvas.getByText('1 changed')).toBeVisible();
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const text = canvas.getByLabelText('Git policy overrides');
    await expect(text).toHaveValue(
      JSON.stringify({ pullRequest: { draft: true } }, null, 2)
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Reset all' }));
    await expect(text).toHaveValue('{}');
    await expect(
      canvas.getByRole('heading', { name: 'Git policy' })
    ).toHaveFocus();
  },
};
/** @type {StoryObj<typeof GitPolicy>} */
export const Overrides = {
  render: () =>
    html`<${Policy}
      initial=${{
        delivery: 'rules',
        rules: [{ path: 'web/', action: 'pull-request', approved: false }],
        deleteMerged: false,
        retentionDays: 30,
        pullRequest: {
          requiredReviewers: [{ path: 'docs/', reviewers: ['editors'] }],
        },
        landing: { mergeMethod: 'ff-only' },
        prePush: [{ command: ['npm', 'test'] }],
      }}
    />`,
  play: async ({ canvas }) => {
    /**
     * @param {string} name - Button to press
     * @returns {Promise<void>} Resolves once the named button has been clicked.
     */
    const press = name => userEvent.click(canvas.getByRole('button', { name }));
    // Each button is replaced, so focus goes on to what took its place.
    await press('Change Labels');
    await expect(canvas.getByRole('textbox', { name: 'Labels' })).toHaveFocus();
    await press('Reset Labels');
    await expect(
      canvas.getByRole('button', { name: 'Change Labels' })
    ).toHaveFocus();
    await press('Reset Merge method');
    await expect(
      canvas.getByRole('button', { name: 'Change Merge method' })
    ).toHaveFocus();
    await press('Change Merge method');
    await expect(
      canvas.getByRole('combobox', { name: 'Merge method' })
    ).toHaveFocus();
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Merge method' }),
      'Fast-forward only'
    );
    await press('Remove rule 1');
    await expect(
      canvas.getByRole('button', { name: 'Add rule' })
    ).toHaveFocus();
    await press('Add rule');
    await press('Add rule');
    await press('Remove rule 1');
    await expect(
      within(canvas.getByRole('group', { name: 'Rule 1' })).getByRole(
        'combobox',
        { name: 'Job kind' }
      )
    ).toHaveFocus();
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const ValidationError = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const text = canvas.getByLabelText('Git policy overrides');
    await userEvent.clear(text);
    await expect(canvas.getByRole('alert')).toHaveTextContent('JSON');
    await userEvent.type(text, '{{"retentionDays":-1,"unknown":false}');
    await expect(canvas.getByRole('alert')).toHaveTextContent('retentionDays');
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'Unknown setting'
    );
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const ClearOverridesPreservesUnfinishedJson = {
  render: () => html`<${Policy} initial=${{ retentionDays: 14 }} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const json = canvas.getByLabelText('Git policy overrides');
    const clear = canvas.getByRole('button', { name: 'Reset all' });
    const unfinished = '{"pullRequest":{"template":"Review notes';
    await userEvent.clear(json);
    await userEvent.paste(unfinished);
    await userEvent.click(clear);
    await expect(json).toHaveValue(unfinished);
    await expect(clear).toBeDisabled();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Discard invalid JSON' })
    );
    await expect(json).toHaveValue(
      JSON.stringify({ retentionDays: 14 }, null, 2)
    );
    await userEvent.click(clear);
    await expect(json).toHaveValue('{}');
  },
};

const policyWithLists = {
  retentionDays: 14,
  prePush: [{ command: ['npm', 'run', 'lint'] }, { command: ['npm', 'test'] }],
  landing: { checks: [['npm', 'test']], baseBranches: ['main'] },
  pullRequest: {
    requiredReviewers: [{ path: 'docs/', reviewers: ['editors'] }],
  },
};

/**
 * @param {{id?:string,queue?:boolean}} props - Project draft fixture
 * @returns {VNode} Markup for the git policy.
 */
const PolicyDraft = ({ id = 'advanced-policy', queue = false }) => {
  const serverValue = {
    policy: JSON.stringify(policyWithLists, null, 2),
    mergeQueue: { checks: [['npm', 'test']], baseBranches: ['main'] },
  };
  const form = useDraftForm({
    key: `story-${id}`,
    serverValue,
    fields: draftFields(serverValue, ['policy', 'mergeQueue']),
  });
  return html`<${GitPolicy}
      project="docs"
      value=${form.values.policy}
      onInput=${form.set('policy')}
      schema=${inputSchema}
      defaults=${defaults}
      onInvalid=${() => {}}
      draftForm=${form}
    />
    ${
      queue &&
      html`<${ProjectPolicy}
        project=${{ name: 'docs' }}
        patch=${form.values.mergeQueue}
        edit=${form.set('mergeQueue')}
        schema=${queueSchema}
        defaults=${queueDefaults}
        onInvalid=${() => {}}
        draftForm=${form}
      />`
    }
    <${ConfirmHost} />`;
};

/** @type {StoryObj<typeof GitPolicy>} */
export const CompleteJsonAfterStructuredEdit = {
  render: () => html`<${PolicyDraft} id="complete-json-after-edit" />`,
  play: async ({ canvas }) => {
    const hooks = within(canvas.getByRole('group', { name: 'Before a push' }));
    const command = within(
      hooks.getByRole('group', { name: 'Hook 1' })
    ).getByRole('textbox', { name: 'Command' });
    const candidate = JSON.stringify({
      ...policyWithLists,
      pullRequest: { ...policyWithLists.pullRequest, template: 'Review notes' },
    });
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const json = canvas.getByLabelText('Git policy overrides');
    await userEvent.clear(json);
    await userEvent.paste(candidate.slice(0, -1));
    await userEvent.type(command, ' --fix');
    await expect(command).toHaveValue('npm run lint --fix');

    await userEvent.type(json, '}');
    await expect(json).toHaveValue(candidate);
    await expect(command).toHaveValue('npm run lint --fix');
    await expect(
      canvas.queryByRole('textbox', { name: 'Description' })
    ).toBeNull();

    await userEvent.click(
      canvas.getByRole('button', { name: 'Apply JSON draft' })
    );
    await expect(
      within(hooks.getByRole('group', { name: 'Hook 1' })).getByRole(
        'textbox',
        { name: 'Command' }
      )
    ).toHaveValue('npm run lint');
    await expect(
      canvas.getByRole('textbox', { name: 'Description' })
    ).toHaveValue('Review notes');
    await expect(
      canvas.queryByRole('button', { name: 'Apply JSON draft' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const ResumeHookAfterCancelingJson = {
  render: () => html`<${PolicyDraft} id="resume-hook" />`,
  play: async ({ canvas }) => {
    const hooks = within(canvas.getByRole('group', { name: 'Before a push' }));
    await userEvent.click(hooks.getByRole('button', { name: 'Add hook' }));
    const command = within(
      hooks.getByRole('group', { name: 'Hook 3' })
    ).getByRole('textbox', { name: 'Command' });
    await userEvent.type(command, '"npm');

    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const json = canvas.getByLabelText('Git policy overrides');
    const candidate = JSON.stringify({
      prePush: [{ command: ['npm', 'run', 'check'] }],
      pullRequest: { template: 'Review notes' },
    });
    await userEvent.clear(json);
    await userEvent.paste(candidate);
    const confirmation = await canvas.findByRole('alertdialog');
    const dialog = within(confirmation);
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(json).toHaveValue(candidate));
    await expect(command).toHaveValue('"npm');
    await userEvent.type(command, '"');
    await expect(command).toHaveValue('"npm"');
    await expect(json).toHaveValue(candidate);

    await userEvent.click(
      canvas.getByRole('button', { name: 'Apply JSON draft' })
    );
    await expect(hooks.getByRole('textbox', { name: 'Command' })).toHaveValue(
      'npm run check'
    );
    await expect(
      canvas.getByRole('textbox', { name: 'Description' })
    ).toHaveValue('Review notes');
    await expect(
      canvas.queryByRole('button', { name: 'Apply JSON draft' })
    ).toBeNull();
  },
};

/** @param {{card:string,action:string,group:string,field:string,pending:string,override:string}} args - List and destructive control
 * @returns {StoryObj<typeof GitPolicy>} Cancel and confirm list replacement */
function protectUnfinishedList({
  card,
  action,
  group,
  field,
  pending,
  override,
}) {
  return {
    render: () => html`<${PolicyDraft} id=${`${card}-${action}`} queue />`,
    play: async ({ canvas }) => {
      const settings = within(canvas.getByRole('region', { name: card }));
      const list = within(settings.getByRole('group', { name: group }));
      const input = list.getByRole('textbox', { name: field });
      await userEvent.clear(input);
      await userEvent.type(input, pending);
      const replace = settings.getByRole('button', { name: action });
      await userEvent.click(replace);
      let confirmation = await canvas.findByRole('alertdialog');
      let dialog = within(confirmation);
      await expect(dialog.getByRole('heading')).toHaveTextContent(
        'Replace lists with unfinished entries?'
      );
      await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
      await expect(list.getByRole('textbox', { name: field })).toHaveValue(
        pending
      );
      await userEvent.click(replace);
      confirmation = await canvas.findByRole('alertdialog');
      dialog = within(confirmation);
      await userEvent.click(
        dialog.getByRole('button', { name: 'Replace lists' })
      );
      const inherited = list.getByRole('button', { name: override });
      await userEvent.click(inherited);
      const restored = list.queryByRole('textbox', { name: field });
      if (field === 'Base branches') {
        await expect(restored).toHaveValue('');
      } else {
        await expect(restored).toBeNull();
      }
    },
  };
}

export const ClearQueueWithUnfinishedCheck = protectUnfinishedList({
  card: 'Merge queue',
  action: 'Reset all',
  group: 'Check commands',
  field: 'check 1',
  pending: 'npm "unfinished',
  override: 'Change Check commands',
});

export const ResetQueueWithUnfinishedBranch = protectUnfinishedList({
  card: 'Merge queue',
  action: 'Reset Base branches',
  group: 'Base branches',
  field: 'Base branches',
  pending: 'release/unfinished',
  override: 'Change Base branches',
});

export const ResetGitPolicyWithUnfinishedReviewer = protectUnfinishedList({
  card: 'Git policy',
  action: 'Reset Reviewers by folder',
  group: 'Reviewers by folder',
  field: 'Reviewers',
  pending: 'unfinished reviewer',
  override: 'Change Reviewers by folder',
});

/** @type {StoryObj<typeof GitPolicy>} */
export const AdvancedPreservesUnfinishedLists = {
  render: () => html`<${PolicyDraft} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Move hook 2 up' })
    );
    const beforePush = within(
      canvas.getByRole('group', { name: 'Before a push' })
    );
    const cases = [
      {
        find: () => beforePush.getAllByRole('textbox', { name: 'Command' })[0],
        suffix: ' "unfinished',
        path: 'prePush',
        replacement: [{ command: ['npm', 'run', 'build'] }],
        applied: 'npm run build',
      },
      {
        find: () => canvas.getByRole('textbox', { name: 'check 1' }),
        suffix: ' "unfinished',
        path: 'landing.checks',
        replacement: [['npm', 'run', 'build']],
        applied: 'npm run build',
      },
      {
        find: () => canvas.getByRole('textbox', { name: 'Protected branches' }),
        suffix: 'unfinished branch',
        path: 'landing.baseBranches',
        replacement: ['release'],
        applied: '',
      },
      {
        find: () =>
          within(
            canvas.getByRole('group', { name: 'Reviewer group 1' })
          ).getByRole('textbox', { name: 'Reviewers' }),
        suffix: 'unfinished reviewer',
        path: 'pullRequest.requiredReviewers',
        replacement: [{ path: 'web/', reviewers: ['owners'] }],
        applied: '',
      },
    ];
    const entries = [];
    for (const testCase of cases) {
      const field = /** @type {HTMLInputElement} */ (testCase.find());
      const pending = field.value + testCase.suffix;
      await userEvent.type(field, testCase.suffix);
      await expect(field).toHaveValue(pending);
      entries.push({ ...testCase, field, pending });
    }
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const json = /** @type {HTMLTextAreaElement} */ (
      canvas.getByLabelText('Git policy overrides')
    );
    /** @param {string} text - Full JSON editor input */
    const enter = async text => {
      await userEvent.clear(json);
      await userEvent.paste(text);
    };
    const initial = JSON.parse(json.value);
    let accepted = { ...initial, retentionDays: 20 };
    await enter(JSON.stringify(accepted));
    await expect(
      canvas.getByRole('spinbutton', {
        name: 'Keep landed branches for (days)',
      })
    ).toHaveValue(20);
    await expect(
      canvas.queryByRole('button', { name: 'Discard invalid JSON' })
    ).toBeNull();
    for (const { find, field, pending } of entries) {
      await expect(find()).toHaveValue(pending);
      await expect(find()).toBe(field);
    }

    for (const [
      index,
      { find, field, path, replacement, applied, pending },
    ] of entries.entries()) {
      const withTemplate = putField(
        accepted,
        'pullRequest.template',
        `Review notes for ${path}`
      );
      const next = putField(withTemplate, path, replacement);
      await enter(JSON.stringify(next));
      let dialog = await canvas.findByRole('alertdialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel' })
      );
      await waitFor(() => expect(json).toHaveValue(JSON.stringify(next)));
      const discard = await canvas.findByRole('button', {
        name: 'Discard JSON draft',
      });
      await expect(field).toHaveValue(pending);

      const revised = putField(withTemplate, path, fieldValue(accepted, path));
      await enter(JSON.stringify(revised));
      await waitFor(() => expect(discard).not.toBeInTheDocument());
      await expect(json).toHaveValue(JSON.stringify(revised));
      await expect(
        canvas.getByRole('textbox', { name: 'Description' })
      ).toHaveValue(withTemplate.pullRequest.template);
      await expect(find()).toHaveValue(pending);

      await enter(JSON.stringify(next));
      dialog = await canvas.findByRole('alertdialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Replace lists' })
      );
      await waitFor(() => expect(find()).toHaveValue(applied));
      await expect(JSON.parse(json.value)).toEqual(next);
      for (const other of entries.slice(index + 1)) {
        await expect(other.find()).toHaveValue(other.pending);
        await expect(other.find()).toBe(other.field);
      }
      accepted = next;
    }
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const EmptyCleanupPreview = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const post = spyOn(api, 'post');
    try {
      for (const paused of [false, true]) {
        const confirm = paused ? 'paused-digest' : 'active-digest';
        post.mockResolvedValueOnce({ remove: [], keep: [], paused, confirm });
        await userEvent.click(
          canvas.getByRole('button', { name: 'Preview cleanup' })
        );
        const modal = await canvas.findByRole('dialog');
        const dialog = within(modal);
        await expect(dialog.queryByText('Confirm deletion')).toBeNull();
        const name = 'Resume automatic cleanup';
        if (paused) {
          post.mockResolvedValueOnce({ deleted: [], keep: [] });
          await userEvent.click(dialog.getByRole('button', { name }));
          await expect(post).toHaveBeenLastCalledWith('/git/cleanup', {
            project: 'docs',
            confirm,
          });
          await expect(dialog.getByText('Deleted 0 branches')).toBeVisible();
        } else {
          await expect(dialog.queryByRole('button', { name })).toBeNull();
          await userEvent.click(
            dialog.getByText('Close', { selector: 'button' })
          );
        }
      }
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const CleanupPreview = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const branches = [
      { name: 'jobs/complete', reason: 'landed', commit: { sha: 'ab34de' } },
    ];
    const post = spyOn(api, 'post')
      .mockResolvedValueOnce({
        remove: branches,
        keep: [],
        confirm: 'preview-digest',
      })
      .mockResolvedValueOnce({
        deleted: branches,
        keep: [],
        backups: [{ name: 'jobs/complete', sha: 'ab34de' }],
      })
      .mockResolvedValueOnce({ restored: true })
      .mockResolvedValueOnce({
        remove: [],
        keep: [{ name: 'jobs/complete', reason: 'landed, kept for 2 days' }],
      });
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Preview cleanup' })
      );
      const dialog = await canvas.findByRole('dialog');
      await expect(dialog).toHaveTextContent('jobs/complete');
      await expect(post).toHaveBeenCalledTimes(1);
      await expect(post).toHaveBeenCalledWith('/git/cleanup', {
        project: 'docs',
        confirm: undefined,
      });
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Confirm deletion' })
      );
      await expect(post).toHaveBeenLastCalledWith('/git/cleanup', {
        project: 'docs',
        confirm: 'preview-digest',
      });
      await expect(dialog).toHaveTextContent('Deleted');
      await expect(dialog).toHaveTextContent('landed (1)');
      await userEvent.click(within(dialog).getByText(/Restore branches/));
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Restore jobs/complete' })
      );
      await expect(post).toHaveBeenCalledWith('/git/cleanup', {
        project: 'docs',
        restore: 'jobs/complete',
      });
      await expect(dialog).toHaveTextContent('landed, kept for 2 days (1)');
    } finally {
      post.mockRestore();
    }
  },
};

const archivedBranches = Array.from({ length: 57 }, (_, index) => ({
  name: `vespiary/j_01demo${String(index + 1).padStart(3, '0')}-archived-branch`,
  sha: (0x1234abc + index).toString(16).padEnd(40, 'a'),
}));
const keptBranches = Array.from({ length: 89 }, (_, index) => ({
  name: `vespiary/j_01demo${String(index + 1).padStart(3, '0')}-retained-branch`,
  reason: index < 60 ? 'retention period' : 'open pull request',
}));

/** @type {StoryObj<typeof GitPolicy>} */
export const LongCleanupPreview = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const post = spyOn(api, 'post').mockResolvedValueOnce({
      remove: [],
      keep: keptBranches,
      backups: archivedBranches,
      confirm: 'preview-digest',
    });
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Preview cleanup' })
      );
      const modal = await canvas.findByRole('dialog');
      const dialog = within(modal);
      const filter = dialog.getByRole('searchbox', { name: 'Filter branches' });
      const kept = dialog.getByText('Kept (89)');
      const archived = dialog.getByText('Restore branches (57)');
      const keptList = within(/** @type {HTMLElement} */ (kept.parentElement));
      const archiveList = within(
        /** @type {HTMLElement} */ (archived.parentElement)
      );
      await userEvent.click(kept);
      await expect(
        keptList.getByText('open pull request (29)')
      ).toBeInTheDocument();
      await expect(keptList.getAllByRole('listitem')).toHaveLength(89);
      await userEvent.type(filter, 'DEMO089');
      await waitFor(() =>
        expect(keptList.getAllByRole('listitem')).toHaveLength(1)
      );
      await expect(keptList.getByText(keptBranches[88].name)).toBeVisible();
      await userEvent.click(kept);
      await userEvent.click(archived);
      await expect(
        archiveList.getByText('No matching branches.')
      ).toBeVisible();

      await userEvent.clear(filter);
      const [branch] = archivedBranches;
      await userEvent.type(filter, branch.sha.slice(0, 7));
      await waitFor(() =>
        expect(archiveList.getAllByRole('listitem')).toHaveLength(1)
      );
      await expect(archiveList.getByText(branch.sha.slice(0, 7))).toBeVisible();
      await expect(
        archiveList.queryByText(branch.sha, { selector: 'code' })
      ).toBeNull();
      const restore = archiveList.getByRole('button', {
        name: `Restore ${branch.name}`,
      });
      await expect(restore).toBeVisible();
      await expect(restore.textContent).toBe('');

      await userEvent.click(
        dialog.getByRole('button', { name: 'Clear the search' })
      );
      await waitFor(() =>
        expect(archiveList.getAllByRole('listitem')).toHaveLength(57)
      );
      const results = dialog.getByRole('region', { name: 'Branch lists' });
      await expect(results.scrollHeight).toBeGreaterThan(results.clientHeight);
      await expect(results.scrollWidth).toBe(results.clientWidth);
      await expect(getComputedStyle(modal).overflowY).toBe('clip');
      await expect(
        dialog.getByText('Close', { selector: 'button' })
      ).toBeVisible();
      await userEvent.unhover(restore);
      filter.blur();
    } finally {
      post.mockRestore();
    }
  },
};

const schema = {
  type: 'object',
  properties: {
    delivery: {
      type: 'string',
      enum: ['branch', 'pull-request', 'merge-queue', 'rules'],
    },
    deleteMerged: { type: 'boolean' },
    retentionDays: { type: 'integer' },
    repoPrePush: { type: 'boolean' },
  },
};
export const GlobalDefaults = {
  render: () =>
    html`<${Card} title="Git policy"
      ><${SchemaForm}
        section="gitPolicy"
        schema=${schema}
        value=${{ delivery: 'branch', deleteMerged: true, retentionDays: 14, repoPrePush: false }}
        onChange=${() => {}}
    /><//>`,
};

/** @type {StoryObj<typeof GitPolicy>} */
export const CommandArguments = {
  render: () => html`<${PolicyDraft} id="command-arguments" />`,
  play: async ({ canvas }) => {
    const hooks = within(canvas.getByRole('group', { name: 'Before a push' }));
    const hook = within(hooks.getByRole('group', { name: 'Hook 1' }));
    await userEvent.click(hook.getByText('Edit arguments'));
    const input = hook.getByLabelText('New argument');
    await userEvent.type(input, 'Demo project');
    const command = hook.getByLabelText('Command');
    await expect(command).toHaveAttribute('readonly');
    await userEvent.keyboard('{Enter}');
    await expect(command).toHaveValue('npm run lint "Demo project"');
    await expect(hook.getByLabelText('New argument')).toHaveFocus();
    await userEvent.click(
      hook.getByRole('button', { name: 'Remove argument 2' })
    );
    await expect(command).toHaveValue('npm run "Demo project"');
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const ProjectCommitMessages = {
  render: () =>
    html`<${GitPolicy}
      project="docs"
      value="{}"
      onInput=${() => {}}
      schema=${inputSchema}
      defaults=${defaults}
      onInvalid=${() => {}}
      trailers=${{ 'Assisted-by': '{agent}' }}
      onTrailers=${() => {}}
    />`,
  play: async ({ canvas }) => {
    const group = canvas.getByRole('region', {
      name: 'Git policy · Commit messages',
    });
    await expect(
      within(group).getByRole('switch', { name: 'Say which agent assisted' })
    ).toBeChecked();
  },
};
