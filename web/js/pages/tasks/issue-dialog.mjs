import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { safeHref } from '../../components/markdown/urls.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { Picker } from './picker.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ issue: any, added: boolean, onAdd: () => void }} props - An open
 * issue, whether it has a task, and how to add one
 * @returns {Markup} Its row
 */
const IssueRow = ({ issue: { key, url, title }, added, onAdd }) =>
  html`<li>
    <span class="muted small">#${key}</span>
    <a
      class="truncate"
      href=${safeHref(url)}
      target="_blank"
      rel="noopener noreferrer"
      >${title}</a
    >
    ${
      added
        ? html`<${Badge}>Added<//>`
        : html`<button
            type="button"
            class="small ghost"
            aria-label=${`Add issue #${key}`}
            onClick=${onAdd}
          >
            Add
          </button>`
    }
  </li>`;

/**
 * @param {string} project - A project's name
 * @returns {(q: string, page: number, signal: AbortSignal) => Promise<{ items: any[], more: boolean }>}
 * Reads its open issues
 */
const issuesOf = project => async (q, page, signal) => {
  const query = new URLSearchParams({ project, q, page: String(page) });
  const answer = await api.get(`/tasks/planned/issues?${query}`, { signal });

  return { items: answer.issues, more: answer.more };
};

/**
 * Adds open issues of a project as tasks, one at a time.
 *
 * @param {{ projects: any[], chosen: string, onClose: () => void }} props - The
 * projects, the one the list shows, and how to close
 * @returns {Markup} The dialog
 */
export const IssueDialog = ({ projects, chosen, onClose }) => {
  const open = projects.filter(
    project => project.sourceKind === 'git' && may('request', project)
  );
  const [name, setName] = useState(
    () => (open.find(item => item.name === chosen) ?? open[0])?.name ?? ''
  );
  const [added, setAdded] = useState(() => new Set());
  /** @param {any} issue - The issue to add */
  const add = async issue => {
    try {
      await api.post('/tasks/planned/issues', {
        project: name,
        issue: issue.url,
      });
      setAdded(known => new Set(known).add(issue.url));
      toast(`Added issue #${issue.key}.`, 'ok');
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }
  };

  return html`<${Modal}
    open=${true}
    title="Add tasks from issues"
    size="md"
    onClose=${onClose}
  >
    <${SelectField}
      label="Project"
      value=${name}
      onChange=${setName}
      options=${open.map(project => ({ value: project.name, label: project.name }))}
    />
    <p class="muted small">
      The open issues of the project's repository. Adding one writes nothing
      there. Its job reads the issue as untrusted data, and the orchestrator
      never approves its landing.
    </p>
    ${
      name
        ? html`<${Picker}
            key=${name}
            label="Search issues"
            placeholder="Words or a number"
            load=${issuesOf(name)}
            empty="No open issues found"
            row=${(/** @type {any} */ issue) =>
              html`<${IssueRow}
                key=${issue.url}
                issue=${issue}
                added=${Boolean(issue.taskId) || added.has(issue.url)}
                onAdd=${() => add(issue)}
              />`}
          />`
        : html`<p class="muted">No project has a Git repository.</p>`
    }
  <//>`;
};
