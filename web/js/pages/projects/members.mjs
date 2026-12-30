import { useState } from 'preact/hooks';

import { useDialogSubmit, Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { RolePicker } from '../../components/forms/role-picker.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, isProjectLimited, may } from '../../lib/rights.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ id: string | null, name: string | null, everywhere: boolean }} Held */

/** @typedef {{ id: string, name: string, groups: Held[] }} Member */

/** @typedef {{ members: Member[], groups: { id: string, name: string }[] }} Membership */

/**
 * A list of actions from before groups has no role to tick, and an owner of
 * the server is changed by an owner alone.
 *
 * @param {Member} member - A member
 * @returns {boolean} Whether the viewer may change their roles here
 */
const changeable = member =>
  !member.groups.some(
    group =>
      group.id === null ||
      (!isAdmin() && group.id === 'owner' && group.everywhere)
  );

/**
 * @param {Member} member - A member
 * @returns {string} Their roles, saying which they hold in every project
 */
const rolesText = member =>
  member.groups
    .map(
      group =>
        `${group.name ?? 'Own permissions'}${group.everywhere ? ' (every project)' : ''}`
    )
    .join(', ');

/**
 * @param {{ members: Member[], onChange: (member: Member) => void }} props - The
 * members and how to change one
 * @returns {Markup} Who has a role in the project
 */
const MemberList = ({ members, onChange }) =>
  members.length === 0
    ? html`<p class="muted">Nobody has a role in this project yet.</p>`
    : html`<ul class="setting-list">
        ${members.map(
          member =>
            html`<li key=${member.id}>
              <div>
                <strong class="break-anywhere">${member.name}</strong>
                <div class="muted small">${rolesText(member)}</div>
              </div>
              ${
                changeable(member) &&
                html`<button
                  type="button"
                  class="small"
                  aria-label=${`Change the roles of ${member.name}`}
                  onClick=${() => onChange(member)}
                >
                  <${Icon} name="edit" />Change
                </button>`
              }
            </li>`
        )}
      </ul>`;

/**
 * Who to add: one of the people listed, or a name typed by whoever may not
 * list them.
 *
 * @param {{ members: Member[], value: string, onChange: (value: string) => void }}
 * props - The members, who is chosen and the change handler
 * @returns {Markup} The field
 */
const Newcomer = ({ members, value, onChange }) => {
  const limited = isProjectLimited();
  const people = useResource(
    signal =>
      limited ? Promise.resolve(null) : api.get('/people', { signal }),
    [limited],
    { events: ['changed.person'], intervalMs: 60_000 }
  );

  if (limited || people.error) {
    return html`<${TextField}
      label="Name"
      value=${value}
      onInput=${onChange}
      required=${true}
      hint="Their name as it is on the People page."
    />`;
  }

  const others = (people.data?.people ?? []).filter(
    (/** @type {any} */ person) =>
      !members.some(member => member.id === person.id)
  );

  return html`<${SelectField}
    label="Person"
    value=${value}
    onChange=${onChange}
    required=${true}
    options=${[
      { value: '', label: 'Choose a person' },
      ...others.map((/** @type {any} */ person) => ({
        value: person.id,
        label: person.name,
      })),
    ]}
  />`;
};

/**
 * The roles to tick. One the viewer may not give stays ticked, and is sent back
 * as it is.
 *
 * @param {Membership['groups']} grantable - What the viewer may give there
 * @param {Held[]} held - What the person has
 * @returns {{ id: string, name: string }[]} The roles
 */
const offeredRoles = (grantable, held) => {
  const offered = new Set(grantable.map(group => group.id));
  const fixed = held.flatMap(group =>
    group.id !== null && !group.everywhere && !offered.has(group.id)
      ? [{ id: group.id, name: group.name ?? group.id }]
      : []
  );

  return [...grantable, ...fixed].filter(
    role => !held.some(group => group.everywhere && group.id === role.id)
  );
};

/**
 * @param {{ groups: { name?: string | null }[] }} props - Roles held in every
 * project
 * @returns {Markup | false} That they are changed elsewhere, when there are any
 */
const Everywhere = ({ groups }) =>
  groups.length > 0 &&
  html`<p class="muted small">
    In every project: ${groups.map(group => group.name).join(', ')}. That is
    changed on the People page.
  </p>`;

/**
 * The roles one person has in the project. What they hold in every project
 * stays as it is.
 *
 * @param
 * {{ project: any, data: Membership, member: Member | null, onDone: () => Promise<void>, onBack: () => void }}
 * props - The project, its members and the roles the viewer may give, who is
 * changed (null adds somebody), and what follows
 * @returns {Markup} The form
 */
const MemberForm = ({ project, data, member, onDone, onBack }) => {
  const held = member?.groups ?? [];
  const here = held.flatMap(group =>
    group.id !== null && !group.everywhere ? [group.id] : []
  );
  const everywhere = held.filter(group => group.everywhere);
  const [picked, setPicked] = useState(
    here.map(group => ({ group, projects: null }))
  );
  const [who, setWho] = useState('');

  const grantable = new Set(data.groups.map(group => group.id));

  const form = useDialogSubmit(
    async () => {
      const target = member?.id ?? who.trim();

      if (data.members.some(other => !member && other.name === target)) {
        throw new Error(`${target} is a member already: use Change.`);
      }

      await api.put(`/people/${encodeURIComponent(target)}/groups`, {
        project: project.id,
        groups: picked.map(item => item.group),
      });
    },
    async () => {
      toast('Roles saved.', 'ok');
      await onDone();
    }
  );

  return html`<${SubmitForm} submission=${form}>
    ${
      member
        ? html`<h3>${member.name}</h3>`
        : html`<${Newcomer}
            members=${data.members}
            value=${who}
            onChange=${setWho}
          />`
    }
    <${Everywhere} groups=${everywhere} />
    <${RolePicker}
      roles=${offeredRoles(data.groups, held)}
      value=${picked}
      onChange=${setPicked}
      locked=${(/** @type {{ id: string }} */ role) => !grantable.has(role.id)}
      legend=${`Roles in ${project.name}`}
    />
    <${FormFooter}
      busy=${form.busy}
      disabled=${!member && (picked.length === 0 || !who.trim())}
      label="Save"
      cancelLabel="Back"
      onCancel=${onBack}
      error=${form.error}
    />
  <//>`;
};

/**
 * @param {{ project: any }} props - The project
 * @returns {Markup} Its members, or the roles of one being changed
 */
export const Members = ({ project }) => {
  const resource = useResource(
    signal =>
      api.get(`/projects/${encodeURIComponent(project.id)}/members`, {
        signal,
      }),
    [project.id],
    {
      events: ['changed.person', 'changed.group', 'changed.project'],
      intervalMs: 60_000,
    }
  );
  // Undefined shows the list, null adds somebody.
  const [member, setMember] = useState(
    /** @type {Member | null | undefined} */ (undefined)
  );
  const data = /** @type {Membership | null | undefined} */ (resource.data);

  if (!data) {
    return resource.error
      ? html`<${ErrorNotice}
          error=${resource.error}
          retry=${resource.reload}
        />`
      : html`<${SkeletonText} label="Loading members" />`;
  }

  if (member !== undefined) {
    return html`<${MemberForm}
      key=${member?.id ?? 'new'}
      project=${project}
      data=${data}
      member=${member}
      onBack=${() => setMember(undefined)}
      onDone=${async () => {
        await resource.reload();
        setMember(undefined);
      }}
    />`;
  }

  return html`<div class="stack">
    <${MemberList} members=${data.members} onChange=${setMember} />
    ${
      data.groups.length > 0 &&
      html`<div class="actions">
        <button type="button" onClick=${() => setMember(null)}>
          <${Icon} name="plus" />Add member
        </button>
      </div>`
    }
  </div>`;
};

/**
 * The members of the project the URL names, at `?members=<id>`.
 *
 * @param {{ list: any[] }} props - The projects shown
 * @returns {Markup} The dialog
 */
export const MembersDialog = ({ list }) => {
  const id = location.value.query.get('members');
  const project = list.find(item => item.id === id && may('manage', item));

  return html`<${Modal}
    open=${Boolean(project)}
    title=${`Members of ${project?.name ?? ''}`}
    onClose=${() => setQuery({ members: null })}
  >
    ${project && html`<${Members} key=${project.id} project=${project} />`}
  <//>`;
};
