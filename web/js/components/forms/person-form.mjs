import {
  CHAT_KINDS,
  PERSON_ACTIONS,
  PERSON_ROLES,
} from '../../lib/constants.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useProjects } from '../../lib/resources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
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
import { beyondRoles, initialDraft, save } from './person-access.mjs';
import { projectNamer, Roles } from './person-roles.mjs';

/** @import { Submission } from '../../types.d.ts' */
/** @import { ChatLimits, Draft, OwnList } from './person-access.mjs' */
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
  group: 'Group chats',
});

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
 * Permissions available to individuals and custom groups.
 * @param {{actions:string[], onChange:(actions:string[])=>void}} props - Selected actions and change handler
 * @returns {Markup[]} The checkboxes
 */
export const PermissionChecks = ({ actions, onChange }) =>
  PERSON_ACTIONS.map(
    action =>
      html`<${CheckField}
        label=${sentenceCase(action)}
        checked=${actions.includes(action)}
        onChange=${(/** @type {boolean} */ on) => onChange(toggled(actions, action, on))}
        hint=${ACTION_HINTS[action]}
      />`
  );

/**
 * A person's own list of actions, which takes the place of roles.
 *
 * @param
 * {{ person?: any, own: OwnList | null, form?: ReturnType<typeof useDraftForm>, onChange: (own: OwnList | null) => void, projectName: (project: string) => string }}
 * props - The person as loaded, their own list (null without one), the change
 * handler and how a project shows
 * @returns {Markup} The fieldset
 */
const PermissionsField = ({ person, own, onChange, form, projectName }) => {
  /**
   * Changes one key of the list.
   *
   * @param {Partial<OwnList>} change - The change
   * @returns {void}
   */
  const patch = change =>
    onChange({ .../** @type {OwnList} */ (own), ...change });

  return html`<${Fieldset} legend="Permissions">
    <${CheckField}
      label="Set permissions for this person"
      checked=${Boolean(own)}
      onChange=${(/** @type {boolean} */ on) =>
        onChange(
          on
            ? {
                // What their roles give them now, for a start.
                actions: [
                  ...(person?.permissions?.actions ?? ['ask', 'request']),
                ],
                projects: person?.permissions?.projects ?? null,
              }
            : null
        )}
      hint="Instead of roles: the actions and projects ticked here."
    />
    ${
      own
        ? html`<${PermissionChecks}
              actions=${own.actions}
              onChange=${(/** @type {string[]} */ actions) => patch({ actions })}
            />
            <${ChipsField}
              label="Only these projects"
              draftEntry=${form ? { form, path: 'own.projects' } : null}
              values=${own.projects ?? []}
              onChange=${(/** @type {string[]} */ values) => patch({ projects: values.length ? values : null })}
              display=${projectName}
              name=${projectName}
              placeholder="project name"
              hint="Leave empty for every project."
            />`
        : null
    }
  <//>`;
};

/**
 * The chats a person is heard in, whatever their roles.
 *
 * @param
 * {{ limits: ChatLimits, form?: ReturnType<typeof useDraftForm>, onChange: (limits: ChatLimits) => void }}
 * props - The limits and the change handler
 * @returns {Markup} The fieldset
 */
const ChatsField = ({ limits, onChange, form }) =>
  html`<${Fieldset} legend="Chats">
    ${CHAT_KINDS.map(
      kind =>
        html`<${CheckField}
          label=${CHAT_LABELS[kind]}
          checked=${limits.chats.includes(kind)}
          onChange=${(/** @type {boolean} */ on) => onChange({ ...limits, chats: toggled(limits.chats, kind, on) })}
        />`
    )}
    <${ChipsField}
      label="Only these channels"
      draftEntry=${form ? { form, path: 'limits.channels' } : null}
      values=${limits.channels ?? []}
      onChange=${(/** @type {string[]} */ values) => onChange({ ...limits, channels: values.length ? values : null })}
      placeholder="channel id"
      hint="Leave empty for every messaging channel."
    />
  <//>`;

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
 * The roles of a person and, for an owner, a list of their own and the chats
 * they are heard in.
 *
 * @param
 * {{ person?: any, draft: Draft, set: (key: keyof Draft) => (value: any) => void, edits: ReturnType<typeof useDraftForm> }}
 * props - The person as loaded, the draft and its field setters
 * @returns {Markup} The fieldsets
 */
const AccessFields = ({ person, draft, set, edits }) => {
  const loaded = useProjects();
  /** @type {any[]} */
  const projects = loaded.data?.projects ?? [];
  const projectName = projectNamer(person, projects);
  // Nothing limits an owner of the server.
  const unlimited = draft.groups.some(
    item => item.group === 'owner' && item.projects === null
  );

  return html`${
    !draft.own &&
    html`<${Roles}
      person=${person}
      projects=${projects}
      value=${draft.groups}
      onChange=${set('groups')}
      projectName=${projectName}
    />`
  }
  ${
    isAdmin() &&
    !unlimited &&
    html`${
        !beyondRoles(person) &&
        html`<${PermissionsField}
          form=${edits}
          person=${person}
          own=${draft.own}
          onChange=${set('own')}
          projectName=${projectName}
        />`
      }
      <${ChatsField}
        form=${edits}
        limits=${draft.limits}
        onChange=${set('limits')}
      />`
  }`;
};

/**
 * Creates a person or edits one. POST /people, PATCH /people/:id and
 * PUT /people/:id/groups. Who is no owner names a newcomer and picks roles,
 * and changes only the roles of somebody already there.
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
  const owner = isAdmin();

  return html`<form class="form person-form" onSubmit=${form.onSubmit}>
    ${
      (owner || !person) &&
      html`<${TextField}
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
        />`
    }
    <${AccessFields}
      person=${person}
      draft=${draft}
      set=${set}
      edits=${edits}
    />
    ${
      owner &&
      html`<${IdentitiesField}
        draftForm=${edits}
        identities=${draft.identities}
        saved=${person?.identities ?? {}}
        configured=${platforms ?? null}
        chatSetup=${chatSetup}
        onChange=${set('identities')}
      />`
    }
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
