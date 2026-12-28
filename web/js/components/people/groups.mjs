import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { PERSON_ACTIONS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { confirmAction, Modal } from '../dialog.mjs';
import { Fieldset } from '../fields/fieldset.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { PermissionChecks } from '../forms/person-form.mjs';
import { Icon } from '../icons.mjs';
import { SkeletonText } from '../skeleton.mjs';
import { Card } from '../ui/card.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{id:string, name:string, builtIn:boolean, permissions:string[]}} Group */

/**
 * A built-in group supplies initial checks only, never a target for a write.
 * @param {{source:Group|null, close:()=>void, saved:()=>void}} props - Starting group and dialog actions
 * @returns {Markup} The editor
 */
const GroupForm = ({ source, close, saved }) => {
  const editing = source && !source.builtIn;
  const [name, setName] = useState(editing ? source.name : '');
  const [permissions, setPermissions] = useState(() =>
    PERSON_ACTIONS.filter(action => source?.permissions.includes(action))
  );
  const form = useSubmit(
    () => {
      if (!editing) {
        return api.post('/groups', { name: name.trim(), permissions });
      }
      const changed = PERSON_ACTIONS.some(
        action =>
          permissions.includes(action) !== source.permissions.includes(action)
      );
      return api.patch(`/groups/${encodeURIComponent(source.id)}`, {
        ...(name.trim() !== source.name && { name: name.trim() }),
        ...(changed && { permissions }),
      });
    },
    { onSuccess: saved }
  );

  return html`<${Modal}
    open
    title=${editing ? 'Edit group' : 'New group'}
    onClose=${close}
    busy=${form.busy}
    onSubmit=${form.onSubmit}
  >
    <${TextField}
      label="Group name"
      required
      maxlength="64"
      value=${name}
      onInput=${setName}
      error=${form.errors.name}
    />
    <${Fieldset} legend="Permissions">
      ${source?.builtIn && html`<p class="small">Only permissions available to custom groups are copied from ${source.name}.</p>`}
      <${PermissionChecks} actions=${permissions} onChange=${setPermissions} />
      ${permissions.includes('approve') && html`<p class="small">When assigned for every project, this group can also approve server actions.</p>`}
      ${!permissions.length && html`<p class="small muted">With no permissions, members can only read.</p>`}
    <//>
    ${editing && html`<p class="small">Changes apply immediately to everyone in this group.</p>`}
    <${FormFooter}
      ...${form}
      label=${editing ? 'Save' : 'Create'}
      onCancel=${close}
      disabled=${!name.trim()}
    />
  <//> `;
};

/**
 * Removes a custom group if nobody is in it.
 * @param {Group} group - The group
 * @param {()=>Promise<void>} reload - Refreshes the list
 */
const removeGroup = async (group, reload) => {
  const ok = await confirmAction({
    title: `Delete ${group.name}?`,
    body: 'Only groups with no members can be deleted.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (ok) {
    await api.del(`/groups/${encodeURIComponent(group.id)}`);
    await reload();
  }
};

/**
 * Group definitions for owners on the People page.
 * @param {{reloadPeople:()=>Promise<void>}} props - Refreshes members after changes
 * @returns {Markup} The list and editor
 */
export const GroupList = ({ reloadPeople }) => {
  const { data, error, reload } = useResource(
    signal => api.get('/groups', { signal }),
    []
  );
  const [source, open] = useState(
    /** @type {Group|null|undefined} */ (undefined)
  );
  /** Closes the editor. */
  const close = () => {
    open(undefined);
  };
  /** Refreshes group names and the access shown on people. */
  const saved = () => {
    close();
    void reload();
    void reloadPeople();
  };
  const actions = html`<button type="button" onClick=${() => open(null)}>
    New group
  </button>`;
  return html`<${Card} title="Groups" actions=${actions}>
    <${ErrorNotice} error=${error} retry=${reload} />
    ${!data && !error && html`<${SkeletonText} label="Loading groups" />`}
    <ul class="access-list">
      ${data?.groups.map(
        (/** @type {Group} */ group) =>
          html`<li class="access-item" key=${group.id}>
            <${Icon} name="people" />
            <span class="access-name"
              ><span>${group.name}</span>
              <span class="small muted"
                >${group.builtIn && 'Built-in · '}${group.permissions.join(', ') || 'Read only'}</span
              >
            </span>
            <span class="row-actions control-row" data-size="small">
              ${
                group.builtIn
                  ? html`<${IconButton}
                      label=${`Copy ${group.name}`}
                      icon="copy"
                      onClick=${() => open(group)}
                    />`
                  : html`<${IconButton}
                        label=${`Edit ${group.name}`}
                        icon="edit"
                        onClick=${() => open(group)}
                      />
                      <${ActionButton}
                        class="small icon danger"
                        label=${`Delete ${group.name}`}
                        onClick=${() => removeGroup(group, reload)}
                        ><${Icon} name="trash"
                      /><//>`
              }
            </span>
          </li>`
      )}
    </ul>
    ${source !== undefined && html`<${GroupForm} ...${{ source, close, saved }} />`}
  <//> `;
};
