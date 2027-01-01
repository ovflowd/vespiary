import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Modal, useDialogSubmit } from '../../components/dialog.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Card } from '../../components/ui/card.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { api } from '../../lib/api.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useListActions } from '../../lib/list-actions.mjs';
import { kindLabel } from '../../lib/project-sources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { gitChoices } from '../projects/project-tokens.mjs';
import {
  accountFor,
  JobToolsBadge,
  JobToolsField,
  mappingDraft,
  toolsFor,
  withAccount,
} from './job-tools.mjs';
import { choices } from './shared.mjs';

/** @import { Submission, Markup } from '../../types.d.ts' */

/** Why an account or profile applies, as people read it. */
const FROM_TEXT = /** @type {Record<string, string>} */ ({
  mapping: 'chosen',
  'host-default': 'default for the host',
  default: 'default',
});

/**
 * The name of an account or profile by id, with why it applies.
 *
 * @param {{ items: any[], id: string | null, from: string | null, name: (item: any) => string }}
 * props - The accounts or profiles, the chosen id, why, and its name
 * @returns {Markup} The cell
 */
const Chosen = ({ items, id, from, name }) => {
  const item = items.find(entry => entry.id === id);
  if (!item) {
    return html`<span class="muted">none</span>`;
  }

  return html`${name(item)}
    <div class="muted small">${FROM_TEXT[from ?? ''] ?? from}</div>`;
};

/**
 * Sets a project's account, profile and gh/glab access. The gh/glab option
 * follows the account the jobs would clone with, and picking one that gives
 * them another CLI, or none, clears it.
 *
 * @param {{ row: any, data: any, onDone: () => void }} props - The project,
 * GET /git and the close handler
 * @returns {Markup} The form
 */
const MappingForm = ({ row, data, onDone }) => {
  const accounts = gitChoices(data.accounts, row);
  const initial = mappingDraft(row, accounts);
  const form = useDraftForm({
    key: 'git-mapping',
    entityId: row.projectId,
    serverValue: initial,
    fields: draftFields(initial),
  });
  const draft = /** @type {ReturnType<typeof mappingDraft>} */ (form.values);
  const { set } = form;
  const tools = toolsFor(
    accountFor(accounts, row.repo, draft.account),
    row.repo
  );
  /**
   * @param {string} value - The account picked, '' for the host's default
   * @returns {void} No value
   */
  const pickAccount = value =>
    form.replace(withAccount(draft, value, { repo: row.repo, accounts }));
  const submit = useMappingSubmit(form, row.projectId, onDone);

  return html`<${SubmitForm} class="stack" submission=${submit}>
    <${SelectField}
      label="Account (clone and push)"
      value=${draft.account}
      onChange=${pickAccount}
      options=${choices(accounts, account => `${account.label} (${account.host})`)}
    />
    <${SelectField}
      label="Profile (commit as)"
      value=${draft.profile}
      onChange=${set('profile')}
      options=${choices(data.profiles, profile => `${profile.name} <${profile.userEmail}>`)}
    />
    <${JobToolsField}
      tools=${tools}
      checked=${draft.tools}
      onChange=${set('tools')}
    />
    <${DraftStatus} form=${form} />
    <${FormFooter}
      busy=${submit.busy}
      error=${submit.error}
      onCancel=${() => {
        form.discard();
        onDone();
      }}
      label="Save"
    />
  <//>`;
};

/**
 * Removes a project's mapping, so the defaults apply.
 *
 * @param {any} row - The project row
 * @returns {Promise<void>}
 */
const resetMapping = async row => {
  try {
    await clearMapping(row);
    toast(`${row.project} uses the defaults again.`, 'ok');
  } catch (error) {
    toastError(error);
  }
};

/**
 * One project row.
 *
 * @param {{ row: any,active:boolean,check:Markup, data: any, onEdit: (row: any) => void }} props - The
 * project, GET /git and the edit handler
 * @returns {Markup} The row
 */
const ProjectRow = ({ row, active, check, data, onEdit }) =>
  html`<tr>
    ${active && html`<td class="select-cell">${check}</td>`}
    <th scope="row">
      <${ProjectLink}
        project=${{ id: row.projectId, name: row.project, sourceKind: row.repo ? 'git' : 'path', source: row.repo ? `https://${row.repo.host}/${row.repo.path}` : '' }}
      />
    </th>
    <td data-label="Repository">
      ${row.repo ? `${row.repo.host}/${row.repo.path}` : html`<span class="muted">${sentenceCase(kindLabel(row.sourceKind ?? 'path'))}</span>`}
    </td>
    <td data-label="Account">
      <${Chosen}
        items=${gitChoices(data.accounts, row)}
        id=${row.accountId}
        from=${row.accountFrom}
        name=${(/** @type {any} */ account) => account.label}
      />
    </td>
    <td data-label="Profile">
      <${Chosen}
        items=${data.profiles}
        id=${row.profileId}
        from=${row.profileFrom}
        name=${(/** @type {any} */ profile) => profile.name}
      />
    </td>
    <td data-label="Tools">
      <${JobToolsBadge} tools=${row.tools} jobTools=${row.jobTools} />
    </td>
    <${ActionsCell}>
      <button type="button" class="small" onClick=${() => onEdit(row)}>
        <${Icon} name="edit" />Edit
      </button>
      ${row.mapped ? html`<${ActionButton} class="small" onClick=${() => resetMapping(row)}>Use defaults<//>` : null}
    <//>
  </tr>`;

/**
 * Opens the import dialog on the Projects page, where repositories are
 * added. Only an owner may import.
 *
 * @returns {Markup} The link, or nothing
 */
const ImportLink = () =>
  isAdmin()
    ? html`<a class="button small primary" href=${href('/projects?import=1')}
        ><${Icon} name="plus" />Import project</a
      >`
    : null;

/**
 * Which account and profile each project's repository uses.
 *
 * @param {{ data: any, loading: boolean, reload: () => Promise<void> }} props
 * - GET /git, whether it loads, and a reload
 * @returns {Markup} The panel
 */
export const ProjectsPanel = ({ data, loading, reload }) => {
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const rows = data?.projects ?? [];
  const mapped = rows
    .filter(row => row.mapped)
    .map(row => ({ ...row, id: row.projectId, name: row.project }));
  const bulk = useListActions(
    mapped,
    [
      {
        label: 'Use defaults',
        noun: 'project',
        confirmVerb: 'Use defaults for',
        icon: 'undo',
        confirm:
          'Each selected project drops its chosen account, profile, GitHub Projects account and gh or glab access, and uses the defaults.',
        apply: clearMapping,
      },
    ],
    reload
  );
  /** Closes the dialog and reloads. */
  const close = () => {
    setEditing(null);
    void reload();
  };

  return html`<div class="stack">
    <${SectionHeader}
      description="Which account and profile each project's repository uses."
    >
      <${ImportLink} />
    <//>
    <${Loaded}
      empty=${!loading && rows.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No projects yet"
          >Import a repository on the Projects page, then pick its account and
          profile here.<//
        ><//
      >`}
    >
      ${bulk.bar}<${RowCards}
        busy=${loading}
        card=${true}
        caption="Repositories"
        columns=${[bulk.active ? SELECT_COLUMN : null, 'Project', 'Repository', 'Account', 'Profile', 'Tools', ACTIONS_COLUMN]}
      >
        ${rows.map(row => html`<${ProjectRow} key=${row.projectId} active=${bulk.active} check=${row.mapped && bulk.check({ id: row.projectId, name: row.project })} row=${row} data=${data} onEdit=${setEditing} />`)}
      <//>
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Git for ${editing?.project ?? ''}`}
      onClose=${close}
    >
      ${editing ? html`<${MappingForm} key=${editing.projectId} row=${rows.find(item => item.projectId === editing.projectId) ?? editing} data=${data} onDone=${close} />` : null}
    <//>
  </div>`;
};

/** @param {ReturnType<typeof useDraftForm>} form - Mapping draft
 * @param {string} id - Project id
 * @param {() => void} onDone - Close and reload
 * @returns {Submission} Submission state and handlers for saving the account
 * mapping
 */
function useMappingSubmit(form, id, onDone) {
  return useDialogSubmit(
    () =>
      form.save(
        async ({ values }) => {
          await api.put(`/git/mappings/${encodeURIComponent(id)}`, {
            account: values.account || null,
            profile: values.profile || null,
            tools: values.tools,
          });
        },
        { unchanged: true }
      ),
    saved => {
      if (saved && !form.isDirty()) {
        onDone();
      }
    }
  );
}

/** @param {any} row - Mapped project
 * @returns {Promise<unknown>} Reset its mapping */
const clearMapping = row =>
  api.del(`/git/mappings/${encodeURIComponent(row.projectId)}`);
