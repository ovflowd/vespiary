import { api } from '../../lib/api.mjs';
import {
  CHAT_KINDS,
  PERSON_ACTIONS,
  PERSON_ROLES,
  ROLE_ACTIONS,
} from '../../lib/constants.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { ChipsField } from '../chips-field.mjs';
import { DraftStatus } from '../draft-status.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { Fieldset } from '../fields/fieldset.mjs';
import { TextField } from '../fields/text-field.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { FormFooter } from './form-footer.mjs';
import { IdentitiesField } from './identities-field.mjs';

/** @import { Submission } from '../../types.d.ts' */
/** @import { Markup } from '../../types.d.ts' */

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  owner:
    'Full control from chat and the dashboard. Their messages reach the orchestrator right away. Taking this role away ends their tokens from before 0.2.0 and those that can do everything an owner can, but not the others.',
  approver:
    'Can approve or deny risky actions and steer the queue from chat and the dashboard.',
  member: 'Can read the dashboard, ask questions and request work.',
  observer: 'Can read the dashboard and ask questions.',
});

const ACTION_HINTS = /** @type {Record<string, string>} */ ({
  ask: 'Their messages reach the orchestrator as questions or information.',
  request:
    'The orchestrator can queue jobs they ask for in chat or the dashboard.',
  approve: 'Can approve or deny risky actions from chat and the dashboard.',
  queue:
    'Can queue, cancel, park, resume and reprioritize jobs from chat and the dashboard.',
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
 * How to show the projects a person is limited to: those of a group are ids.
 *
 * @param {any} person - The person as loaded, if any
 * @returns {(project: string) => string} The name of one, or what it is
 * stored as when it has none
 */
const projectNamer = person => {
  const names = new Map(
    (person?.groups ?? []).flatMap((/** @type {any} */ group) =>
      (group.projectNames ?? []).map(
        (/** @type {string} */ name, /** @type {number} */ index) => [
          group.projects[index],
          name,
        ]
      )
    )
  );

  return project => names.get(project) ?? project;
};

/**
 * What a person may do from chat: their roles' defaults, or permissions of
 * their own with project, chat and channel scopes.
 *
 * @param
 * {{ roles: string[], permissions: Permissions | null, form?: ReturnType<typeof useDraftForm>, onChange: (permissions: Permissions | null) => void, projectName: (project: string) => string }}
 * props - Roles, own permissions (null for the roles'), the change handler
 * and how a project shows
 * @returns {Markup} The fieldset
 */
const PermissionsField = ({
  roles,
  permissions,
  onChange,
  form,
  projectName,
}) => {
  const owner = roles.includes('owner');
  /**
   * Changes one key of the permissions.
   *
   * @param {Partial<Permissions>} change - The change
   * @returns {void}
   */
  const patch = change =>
    onChange({ .../** @type {Permissions} */ (permissions), ...change });

  return html`<${Fieldset} legend="Permissions">
    <${CheckField}
      label="Set permissions for this person"
      checked=${Boolean(permissions)}
      onChange=${(/** @type {boolean} */ on) => onChange(on ? fromRoles(roles) : null)}
      hint=${owner ? 'Owners can always do everything, in every project and chat.' : 'When off, their roles apply in every project and chat.'}
    />
    ${
      permissions && !owner
        ? html`${PERSON_ACTIONS.map(
              action =>
                html`<${CheckField}
                  label=${sentenceCase(action)}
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
              draftEntry=${form ? { form, path: 'permissions.projects' } : null}
              values=${permissions.projects ?? []}
              onChange=${(/** @type {string[]} */ values) => patch({ projects: values.length ? values : null })}
              display=${projectName}
              name=${projectName}
              placeholder="project name"
              hint="Leave empty for every project."
            />
            <${ChipsField}
              label="Only these channels"
              draftEntry=${form ? { form, path: 'permissions.channels' } : null}
              values=${permissions.channels ?? []}
              onChange=${(/** @type {string[]} */ values) => patch({ channels: values.length ? values : null })}
              placeholder="channel id"
              hint="Leave empty for every messaging channel."
            />`
        : null
    }
  <//>`;
};

/**
 * A checkbox per role.
 *
 * @param
 * {{ roles: string[], onChange: (roles: string[]) => void, error?: string }}
 * props - Chosen roles, change handler and the inline error
 * @returns {Markup} The fieldset
 */
export const RolesField = ({ roles, onChange, error }) => {
  /**
   * Adds or removes one role.
   *
   * @param {string} role - The role
   * @param {boolean} on - Whether it is now chosen
   * @returns {void}
   */
  const toggle = (role, on) => onChange(toggled(roles, role, on));

  return html`<${Fieldset} legend="Roles">
    ${PERSON_ROLES.map(
      role =>
        html`<${CheckField}
          label=${sentenceCase(role)}
          checked=${roles.includes(role)}
          onChange=${(/** @type {boolean} */ on) => toggle(role, on)}
          hint=${ROLE_HINTS[role]}
        />`
    )}
    ${error ? html`<span class="error">${error}</span>` : null}
  <//>`;
};

/**
 * Aliases and description: how chat and the orchestrator know a person.
 *
 * @param
 * {{ draft: Draft, set: (key: keyof Draft) => (value: any) => void, form?: ReturnType<typeof useDraftForm>, error?: string }}
 * props - The draft, its field setters and the description's error
 * @returns {Markup} The fields
 */
const AboutFields = ({ draft, set, error, form }) =>
  html`<${ChipsField}
      label="Aliases"
      draftEntry=${form ? { form, path: 'aliases' } : null}
      values=${draft.aliases}
      onChange=${set('aliases')}
      placeholder="Bobby"
      hint="Other names chat commands and the orchestrator know them by."
    />
    <${MarkdownField}
      label="Description"
      value=${draft.description}
      onInput=${set('description')}
      rows=${3}
      spellcheck=${true}
      error=${error}
      hint="Who they are and what they can ask for. The orchestrator treats it as trusted context."
    />`;

/**
 * @typedef {object} Draft
 * @property {string} name - Name
 * @property {string[]} roles - Roles
 * @property {string[]} aliases - Other names
 * @property {string} description - What the orchestrator reads about them
 * @property {Permissions | null} permissions - Own permissions, or null
 * @property {Record<string, string[]>} identities - Chat ids by platform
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
});

/**
 * Whether a value is the one a person was loaded with.
 *
 * @param {unknown} value - The edited value
 * @param {unknown} loaded - The loaded one
 * @returns {boolean} True when it is
 */
const same = (value, loaded) =>
  JSON.stringify(value) === JSON.stringify(loaded ?? null);

/**
 * The permissions an edit sends: only the chats when nothing else of them
 * changed, since for somebody in groups the list shown here is not all they
 * may do, and must not replace it.
 *
 * @param {Permissions | null} permissions - The edited ones
 * @param {Permissions | null | undefined} loaded - The loaded ones
 * @returns {Partial<Permissions> | null} What to send
 */
const changedPermissions = (permissions, loaded) =>
  permissions &&
  loaded &&
  same(permissions.actions, loaded.actions) &&
  same(permissions.projects, loaded.projects)
    ? { chats: permissions.chats, channels: permissions.channels }
    : permissions;

/**
 * The body of an edit: permissions only when they changed, since sending
 * untouched ones would re-check their projects on every save, and the server
 * keeps the stored ones when the key is left out. Roles too: they would
 * replace groups this form does not show. Changed ones take the permissions
 * shown with them: alone they are groups for every project, and the form says
 * they apply only once those permissions are off.
 *
 * @param {any} person - The person as loaded
 * @param {Draft} body - The edited draft
 * @returns {Record<string, unknown>} What to send
 */
const changesOf = (person, body) => {
  const { permissions, roles, ...rest } = body;

  if (permissions && !same(roles, person.roles)) {
    return body;
  }

  return {
    ...rest,
    ...(same(roles, person.roles) ? {} : { roles }),
    ...(same(permissions, person.permissions)
      ? {}
      : { permissions: changedPermissions(permissions, person.permissions) }),
  };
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
 * {{ person?: any, platforms?: string[] | null, chatSetup?: string, onDone: (person: any) => void, onCancel?: () => void }}
 * props - The person to edit (none adds one), the platforms with a chat channel
 * (null or none when unknown), where to set one up, called with the saved
 * person, and the cancel handler
 * @returns {Markup} The form
 */
export const PersonForm = ({
  person,
  platforms,
  chatSetup,
  onDone,
  onCancel,
}) => {
  const edits = usePersonDraft(person);
  const draft = /** @type {Draft} */ (edits.values);
  const { set } = edits;
  const form = usePersonSubmit(edits, person, onDone);

  return html`<form class="form person-form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Name"
      value=${draft.name}
      onInput=${set('name')}
      required=${true}
      error=${form.errors.name}
    />
    <${AboutFields}
      form=${edits}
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
      form=${edits}
      roles=${draft.roles}
      permissions=${draft.permissions}
      onChange=${set('permissions')}
      projectName=${projectNamer(person)}
    />
    <${IdentitiesField}
      draftForm=${edits}
      identities=${draft.identities}
      saved=${person?.identities ?? {}}
      configured=${platforms ?? null}
      chatSetup=${chatSetup}
      onChange=${set('identities')}
    />
    <${DraftStatus} form=${edits} />
    <${FormFooter}
      busy=${form.busy}
      label=${person ? 'Save' : 'Add person'}
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};

/**
 * @param {any} person - Current person or a new entry
 * @returns {ReturnType<typeof useDraftForm>} The editable person fields and save controls for the current member or a new entry.
 */
function usePersonDraft(person) {
  const initial = initialDraft(person);
  return useDraftForm({
    key: 'person',
    entityId: person?.id,
    serverValue: initial,
    fields: draftFields(initial),
  });
}

/** @param {ReturnType<typeof useDraftForm>} edits - Person draft
 * @param {any} person - Current person
 * @param {(person: any) => void} onDone - Saved callback
 * @returns {Submission} Submission state and handlers that invoke the callback after saving.
 */
function usePersonSubmit(edits, person, onDone) {
  return useSubmit(
    async () => {
      let saved;
      const complete = await edits.save(
        async ({ values }) => {
          saved = await save(person, /** @type {Draft} */ (values));
          if (person) {
            return { value: initialDraft(saved) };
          }
        },
        { reset: !person, unchanged: !person }
      );
      if (complete) {
        toast(person ? 'Saved.' : 'Person added.', 'ok');
        if (!edits.isDirty()) {
          onDone(saved);
        }
      }
    },
    { savesDraft: true }
  );
}
