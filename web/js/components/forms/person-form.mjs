import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { PERSON_ROLES, PLATFORMS } from '../../lib/constants.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { CheckField, ChipsField, TextField } from '../fields.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { Markup } from '../../types.d.ts' */

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  owner:
    'Full control from chat; their messages reach the orchestrator immediately.',
  approver: 'May approve or deny risky actions.',
  member: 'May ask questions and give information.',
  observer: 'Receives progress, cannot command.',
});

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
  const toggle = (role, on) =>
    onChange(
      on ? [...new Set([...roles, role])] : roles.filter(item => item !== role)
    );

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
 * Creates a person or edits one. POST /people, PATCH /people/:id.
 *
 * @param
 * {{ person?: any, onDone: (person: any) => void, onCancel?: () => void }}
 * props - The person to edit (none adds one), called with the saved person, and
 * the cancel handler
 * @returns {Markup} The form
 */
export const PersonForm = ({ person, onDone, onCancel }) => {
  const [name, setName] = useState(person?.name ?? '');
  const [roles, setRoles] = useState(
    /** @type {string[]} */ (person?.roles ?? ['member'])
  );
  const [preferDm, setPreferDm] = useState(Boolean(person?.preferDm));
  const [identities, setIdentities] = useState(
    /** @type {Record<string, string[]>} */ (
      structuredClone(person?.identities ?? {})
    )
  );

  const form = useSubmit(async () => {
    const body = { name: name.trim(), roles, preferDm, identities };
    const request = person
      ? api.patch(`/people/${encodeURIComponent(person.id)}`, body)
      : api.post('/people', body);
    const saved = await request;
    toast(person ? 'Saved.' : `${name.trim()} added.`, 'ok');
    onDone(saved);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Name"
      value=${name}
      onInput=${setName}
      required=${true}
      error=${form.errors.name}
    />
    <${RolesField}
      roles=${roles}
      onChange=${setRoles}
      error=${form.errors.roles}
    />
    <${IdentitiesField} identities=${identities} onChange=${setIdentities} />
    <${CheckField}
      label="Prefer direct messages"
      checked=${preferDm}
      onChange=${setPreferDm}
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
