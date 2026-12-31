import { useRef, useState } from 'preact/hooks';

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
 * Applies the checks changed here to the group as it is now, so saving does
 * not bring back what another owner took away meanwhile.
 * @param {Group|null} source - Starting group, as last loaded
 * @returns {[string[], (next: string[]) => void]} The checks and their setter
 */
const usePermissions = source => {
  const [toggled, setToggled] = useState(
    /** @type {Record<string, boolean>} */ ({})
  );
  const permissions = PERSON_ACTIONS.filter(
    action => toggled[action] ?? source?.permissions.includes(action)
  );
  /**
   * @param {string[]} next - The actions ticked now
   * @returns {void}
   */
  const change = next => {
    const changed = PERSON_ACTIONS.filter(
      action => next.includes(action) !== permissions.includes(action)
    ).map(action => [action, next.includes(action)]);
    setToggled({ ...toggled, ...Object.fromEntries(changed) });
  };
  return [permissions, change];
};

/**
 * A built-in group supplies initial checks only, never a target for a write.
 * @param {{source:Group|null, close:()=>void, saved:(group:Group)=>void}} props - Starting group and dialog actions
 * @returns {Markup} The editor
 */
const GroupForm = ({ source, close, saved }) => {
  const editing = source && !source.builtIn;
  const [typed, setName] = useState(
    /** @type {string|undefined} */ (undefined)
  );
  const name = typed ?? (editing ? source.name : '');
  const [permissions, setPermissions] = usePermissions(source);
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
 * @param {(id:string)=>void} removed - Drops the deleted group
 */
const removeGroup = async (group, removed) => {
  const ok = await confirmAction({
    title: `Delete ${group.name}?`,
    body: 'Only groups with no members can be deleted.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (ok) {
    await api.del(`/groups/${encodeURIComponent(group.id)}`);
    removed(group.id);
  }
};

/**
 * Loads the list and applies successful writes before refreshing it.
 * @returns {ReturnType<typeof useResource<{groups:Group[]}>> & {refresh:(id:string, group?:Group)=>void}} Group data and actions
 */
const useGroups = () => {
  const resource = useResource(signal => api.get('/groups', { signal }), [], {
    events: ['changed.group'],
    intervalMs: 60_000,
  });
  // A slow delete ends in the render that started it, after other changes.
  const latest = useRef(resource.data);
  latest.current = resource.data;
  /**
   * Keep the confirmed change editable even if the next read fails.
   * @param {string} id - Group that changed
   * @param {Group} [group] - Saved group, absent after deletion
   */
  const refresh = (id, group) => {
    const groups = [...(latest.current?.groups ?? [])];
    const index = groups.findIndex(item => item.id === id);
    if (group) {
      groups[index === -1 ? groups.length : index] = group;
    } else if (index !== -1) {
      groups.splice(index, 1);
    }
    resource.replace({ groups });
    void resource.reload();
  };
  return { ...resource, refresh };
};

/**
 * Group definitions for owners on the People page.
 * @param {{reloadPeople:()=>Promise<void>}} props - Refreshes members after changes
 * @returns {Markup} The list and editor
 */
export const GroupList = ({ reloadPeople }) => {
  const { data, error, reload, refresh } = useGroups();
  const [opened, open] = useState(
    /** @type {Group|null|undefined} */ (undefined)
  );
  const source =
    opened && (data?.groups.find(group => group.id === opened.id) ?? opened);
  /** Closes the editor. */
  const close = () => {
    open(undefined);
  };
  /** @param {Group} group - Group returned by the successful write */
  const saved = group => {
    close();
    refresh(group.id, group);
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
        group =>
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
                        onClick=${() => removeGroup(group, refresh)}
                        ><${Icon} name="trash"
                      /><//>`
              }
            </span>
          </li>`
      )}
    </ul>
    ${opened !== undefined && html`<${GroupForm} ...${{ source, close, saved }} />`}
  <//> `;
};
