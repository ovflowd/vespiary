import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { PERSON_ROLES } from '../../lib/constants.mjs';
import { dateTime, numberInput } from '../../lib/format.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { SecretOnce } from '../buttons.mjs';
import {
  CheckField,
  Fieldset,
  FormActions,
  SelectField,
  TextField,
} from '../fields.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { Notice } from '../notice.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Default lifetime of an invite. */
const DEFAULT_TTL_HOURS = '24';

const TTL_OPTIONS = [
  { value: '1', label: '1 hour' },
  { value: '24', label: '24 hours' },
  { value: '168', label: '7 days' },
];

/** The select's value for a person who is not listed yet. */
const NEW_PERSON = '';

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  owner: 'Full control from chat.',
  approver: 'Can approve or deny risky actions and steer the queue from chat.',
  member: 'Can ask questions and request work from chat.',
  observer: 'Can ask questions from chat.',
});

/**
 * A checkbox per role, for a person the invite adds.
 *
 * @param
 * {{ roles: string[], onChange: (roles: string[]) => void, error?: string }}
 * props - The chosen roles, the change handler and the inline error
 * @returns {Markup} The fieldset
 */
const RoleChecks = ({ roles, onChange, error }) =>
  html`<${Fieldset} legend="Roles">
    ${PERSON_ROLES.map(
      role =>
        html`<${CheckField}
          label=${role}
          checked=${roles.includes(role)}
          onChange=${(/** @type {boolean} */ on) => onChange(on ? [...roles, role] : roles.filter(item => item !== role))}
          hint=${ROLE_HINTS[role]}
        />`
    )}
    ${error ? html`<span class="error">${error}</span>` : null}
  <//>`;

/**
 * Invites a person to add a dashboard passkey: someone listed here, or someone
 * new, who is added with the roles picked. POST /auth/invites.
 *
 * @param
 * {{ people: any[], person?: any, onCreated: (invite: any) => void, onCancel: () => void }}
 * props - Everyone listed, the person to invite (none picks someone new),
 * called with the created invite, and the cancel handler
 * @returns {Markup} The form
 */
export const InviteForm = ({ people, person, onCreated, onCancel }) => {
  const [who, setWho] = useState(person?.id ?? NEW_PERSON);
  const [name, setName] = useState('');
  const [roles, setRoles] = useState(['member']);
  const [ttlHours, setTtlHours] = useState(DEFAULT_TTL_HOURS);
  const fresh = who === NEW_PERSON;
  const form = useSubmit(async () => {
    const invite = await api.post('/auth/invites', {
      person: fresh ? { name: name.trim(), roles } : who,
      ttlHours: numberInput(ttlHours, Number(DEFAULT_TTL_HOURS)),
    });
    onCreated(invite);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${SelectField}
      label="Who"
      value=${who}
      onChange=${setWho}
      options=${[{ value: NEW_PERSON, label: 'Someone new' }, ...people.map(item => ({ value: item.id, label: item.name }))]}
    />
    ${
      fresh
        ? html`<${TextField}
              label="Name"
              value=${name}
              onInput=${setName}
              required=${true}
              error=${form.errors['person.name'] ?? form.errors.person}
              hint="They’re added to People with these roles now. The link adds their passkey."
            />
            <${RoleChecks}
              roles=${roles}
              onChange=${setRoles}
              error=${form.errors['person.roles']}
            />`
        : null
    }
    <${SelectField}
      label="Valid for"
      value=${ttlHours}
      onChange=${setTtlHours}
      options=${TTL_OPTIONS}
    />
    <${Notice}
      tone="warn"
      title="Anyone who opens the link gets into the dashboard"
    >
      <p>
        It works once and adds a passkey that can do what the person’s roles
        allow. An owner’s passkey can do everything. Send it privately.
      </p>
    <//>
    <${FormFooter}
      busy=${form.busy}
      label="Create invite link"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};

/**
 * A new invite link, shown once.
 *
 * @param {{ invite: any, onClose: () => void }} props - The created invite,
 * and the close handler
 * @returns {Markup} The link and a done button
 */
export const InviteLink = ({ invite, onClose }) =>
  html`<p>
      Send this link to ${invite.person.name}. Opening it adds a passkey for
      them on their device.
    </p>
    <${SecretOnce}
      value=${invite.url}
      note=${`Works once, until ${dateTime(invite.expiresAt)}. It won’t be shown again.`}
    />
    <${FormActions}>
      <button type="button" class="primary" onClick=${onClose}>Done</button>
    <//>`;
