import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import {
  CHAT_KINDS,
  PERSON_ACTIONS,
  PERSON_ROLES,
  PLATFORMS,
  ROLE_ACTIONS,
} from '../../lib/constants.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { CheckField, ChipsField, TextField } from '../fields.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { Markup } from '../../types.d.ts' */

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  owner:
    'Full control from chat; their messages reach the orchestrator immediately.',
  approver: 'May approve or deny risky actions and steer the queue.',
  member: 'May ask questions and ask for work.',
  observer: 'May ask questions only.',
});

const ACTION_HINTS = /** @type {Record<string, string>} */ ({
  ask: 'Their messages reach the orchestrator, as questions or information.',
  request: 'The orchestrator may queue jobs they ask for.',
  approve: 'May approve or deny risky actions.',
  queue: 'May cancel, park, resume and reprioritize jobs from chat.',
});

const CHAT_LABELS = /** @type {Record<string, string>} */ ({
  dm: 'Direct messages',
  group: 'Groups',
});

/**
 * @typedef {object} Permissions
 * @property {string[]} actions - What they may do
 * @property {string[] | null} projects - Projects, or null for all
 * @property {string[]} chats - dm, group
 * @property {string[] | null} channels - Channel ids, or null for all
 */

/**
 * Toggles a value in a list.
 *
 * @param {string[]} list - The list
 * @param {string} value - The value
 * @param {boolean} on - Whether it should be in
 * @returns {string[]} The new list
 */
const toggled = (list, value, on) =>
  on ? [...new Set([...list, value])] : list.filter(item => item !== value);

/**
 * Starting permissions for a person who gets their own: what their roles
 * give, everywhere.
 *
 * @param {string[]} roles - Their roles
 * @returns {Permissions} The permissions
 */
const fromRoles = roles => ({
  actions: PERSON_ACTIONS.filter(action =>
    roles.some(role => ROLE_ACTIONS[role]?.includes(action))
  ),
  projects: null,
  chats: [...CHAT_KINDS],
  channels: null,
});

/**
 * What a person may do from chat: their roles' defaults, or permissions of
 * their own with project, chat and channel scopes.
 *
 * @param
 * {{ roles: string[], permissions: Permissions | null, onChange: (permissions: Permissions | null) => void }}
 * props - Roles, own permissions (null for the roles') and the change handler
 * @returns {Markup} The fieldset
 */
const PermissionsField = ({ roles, permissions, onChange }) => {
  const owner = roles.includes('owner');
  /**
   * Changes one key of the permissions.
   *
   * @param {Partial<Permissions>} change - The change
   * @returns {void}
   */
  const patch = change =>
    onChange({ .../** @type {Permissions} */ (permissions), ...change });

  return html`<fieldset>
    <legend>Permissions</legend>
    <${CheckField}
      label="Set permissions for this person"
      checked=${Boolean(permissions)}
      onChange=${(/** @type {boolean} */ on) => onChange(on ? fromRoles(roles) : null)}
      hint=${owner ? 'Owners may always do everything, everywhere.' : 'Off: what their roles give, in every project and chat.'}
    />
    ${
      permissions && !owner
        ? html`${PERSON_ACTIONS.map(
              action =>
                html`<${CheckField}
                  label=${action}
                  checked=${permissions.actions.includes(action)}
                  onChange=${(/** @type {boolean} */ on) => patch({ actions: toggled(permissions.actions, action, on) })}
                  hint=${ACTION_HINTS[action]}
                />`
            )}
            ${CHAT_KINDS.map(
              kind =>
                html`<${CheckField}
                  label=${CHAT_LABELS[kind]}
                  checked=${permissions.chats.includes(kind)}
                  onChange=${(/** @type {boolean} */ on) => patch({ chats: toggled(permissions.chats, kind, on) })}
                />`
            )}
            <${ChipsField}
              label="Only these projects"
              values=${permissions.projects ?? []}
              onChange=${(/** @type {string[]} */ values) => patch({ projects: values.length ? values : null })}
              placeholder="project name"
              hint="Empty: every project."
            />
            <${ChipsField}
              label="Only these channels"
              values=${permissions.channels ?? []}
              onChange=${(/** @type {string[]} */ values) => patch({ channels: values.length ? values : null })}
              placeholder="channel id"
              hint="Empty: every messaging channel."
            />`
        : null
    }
  </fieldset>`;
};

/** What a user id looks like on each platform. */
const IDENTITY_PLACEHOLDERS = /** @type {Record<string, string>} */ ({
  whatsapp: '4915112345678',
  telegram: '123456789',
  discord: '80351110224678912',
  slack: 'U0123ABCD',
});

/**
 * A checkbox per role.
 *
 * @param
 * {{ roles: string[], onChange: (roles: string[]) => void, error?: string }}
 * props - Chosen roles, change handler and the inline error
 * @returns {Markup} The fieldset
 */
const RolesField = ({ roles, onChange, error }) => {
  /**
   * Adds or removes one role.
   *
   * @param {string} role - The role
   * @param {boolean} on - Whether it is now chosen
   * @returns {void}
   */
  const toggle = (role, on) => onChange(toggled(roles, role, on));

  return html`<fieldset>
    <legend>Roles</legend>
    ${PERSON_ROLES.map(
      role =>
        html`<${CheckField}
          label=${role}
          checked=${roles.includes(role)}
          onChange=${(/** @type {boolean} */ on) => toggle(role, on)}
          hint=${ROLE_HINTS[role]}
        />`
    )}
    ${error ? html`<span class="error">${error}</span>` : null}
  </fieldset>`;
};

/**
 * The chat user ids of a person, per platform.
 *
 * @param
 * {{ identities: Record<string, string[]>, onChange: (identities: Record<string, string[]>) => void }}
 * props - Ids by platform and the change handler
 * @returns {Markup} The fieldset
 */
const IdentitiesField = ({ identities, onChange }) =>
  html`<fieldset>
    <legend>Chat identities</legend>
    <p class="muted small">
      The platform user id of this person. Easier: save, then send them a link
      code and they reply
      <code>/link CODE</code> from the chat app.
    </p>
    ${PLATFORMS.map(
      platform =>
        html`<${ChipsField}
          label=${platform.label}
          values=${identities[platform.id] ?? []}
          onChange=${(/** @type {string[]} */ values) => onChange({ ...identities, [platform.id]: values })}
          placeholder=${IDENTITY_PLACEHOLDERS[platform.id]}
        />`
    )}
  </fieldset>`;

/**
 * Aliases and description: how chat and the orchestrator know a person.
 *
 * @param
 * {{ draft: Draft, set: (key: keyof Draft) => (value: any) => void, error?: string }}
 * props - The draft, its field setters and the description's error
 * @returns {Markup} The fields
 */
const AboutFields = ({ draft, set, error }) =>
  html`<${ChipsField}
      label="Aliases"
      values=${draft.aliases}
      onChange=${set('aliases')}
      placeholder="Bobby"
      hint="Other names chat commands and the orchestrator know them by."
    />
    <${TextField}
      label="Description"
      value=${draft.description}
      onInput=${set('description')}
      multiline=${true}
      rows=${3}
      spellcheck=${true}
      error=${error}
      hint="Who they are and what they may ask for. The orchestrator reads it as trusted context."
    />`;

/**
 * @typedef {object} Draft
 * @property {string} name - Name
 * @property {string[]} roles - Roles
 * @property {string[]} aliases - Other names
 * @property {string} description - What the orchestrator reads about them
 * @property {Permissions | null} permissions - Own permissions, or null
 * @property {Record<string, string[]>} identities - Chat ids by platform
 * @property {boolean} preferDm - Questions by DM
 */

/**
 * The form's starting values: the person's, or a new member's.
 *
 * @param {any} person - The person to edit, if any
 * @returns {Draft} The draft
 */
const initialDraft = person => ({
  name: person?.name ?? '',
  roles: person?.roles ?? ['member'],
  aliases: person?.aliases ?? [],
  description: person?.description ?? '',
  permissions: person?.permissions ? structuredClone(person.permissions) : null,
  identities: structuredClone(person?.identities ?? {}),
  preferDm: Boolean(person?.preferDm),
});

/**
 * The body of an edit: permissions only when they changed, since sending
 * untouched ones would re-check their projects on every save, and the server
 * keeps the stored ones when the key is left out.
 *
 * @param {any} person - The person as loaded
 * @param {Draft} body - The edited draft
 * @returns {Partial<Draft>} What to send
 */
const changesOf = (person, body) => {
  const { permissions, ...rest } = body;
  const unchanged =
    JSON.stringify(permissions) === JSON.stringify(person.permissions ?? null);

  return unchanged ? rest : body;
};

/**
 * Saves the draft: POST /people for a new person, PATCH /people/:id for an
 * edit.
 *
 * @param {any} person - The person as loaded, if editing
 * @param {Draft} draft - The form's values
 * @returns {Promise<any>} The saved person
 */
const save = (person, draft) => {
  const body = {
    ...draft,
    name: draft.name.trim(),
    description: draft.description.trim(),
  };

  return person
    ? api.patch(
        `/people/${encodeURIComponent(person.id)}`,
        changesOf(person, body)
      )
    : api.post('/people', body);
};

/**
 * Creates a person or edits one. POST /people, PATCH /people/:id.
 *
 * @param
 * {{ person?: any, onDone: (person: any) => void, onCancel?: () => void }}
 * props - The person to edit (none adds one), called with the saved person, and
 * the cancel handler
 * @returns {Markup} The form
 */
export const PersonForm = ({ person, onDone, onCancel }) => {
  const [draft, setDraft] = useState(() => initialDraft(person));
  /**
   * Returns a setter for one field of the draft.
   *
   * @param {keyof Draft} key - The field
   * @returns {(value: any) => void} The setter
   */
  const set = key => value =>
    setDraft(current => ({ ...current, [key]: value }));

  const form = useSubmit(async () => {
    const saved = await save(person, draft);
    toast(person ? 'Saved.' : `${saved.name} added.`, 'ok');
    onDone(saved);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Name"
      value=${draft.name}
      onInput=${set('name')}
      required=${true}
      error=${form.errors.name}
    />
    <${AboutFields}
      draft=${draft}
      set=${set}
      error=${form.errors.description}
    />
    <${RolesField}
      roles=${draft.roles}
      onChange=${set('roles')}
      error=${form.errors.roles}
    />
    <${PermissionsField}
      roles=${draft.roles}
      permissions=${draft.permissions}
      onChange=${set('permissions')}
    />
    <${IdentitiesField}
      identities=${draft.identities}
      onChange=${set('identities')}
    />
    <${CheckField}
      label="Prefer direct messages"
      checked=${draft.preferDm}
      onChange=${set('preferDm')}
      hint="Questions for this person go to a DM, with an informational copy in the group."
    />
    <${FormFooter}
      busy=${form.busy}
      label=${person ? 'Save' : 'Add person'}
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
