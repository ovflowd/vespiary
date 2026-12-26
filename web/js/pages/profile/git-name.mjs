import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { CancelButton, useDialogSubmit } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { KNOWN_HOSTS } from '../../lib/project-sources.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Where the addresses of an account count: everywhere if GitHub or GitLab
 * confirmed them, else on its own host only.
 *
 * @param {{ host: string }} account - The account
 * @returns {string | null} The only host, or null for everywhere
 */
const reachOf = ({ host }) => (Object.hasOwn(KNOWN_HOSTS, host) ? null : host);

/**
 * An address to compare with others. GitHub's private one stays the same user's
 * after a new login.
 *
 * @param {string} email - The address
 * @returns {string} Its key
 */
const keyOf = email =>
  email
    .toLowerCase()
    .replace(/^(\d+\+).+(?=@users\.noreply\.github\.com$)/, '$1');

/**
 * The addresses a person can still commit with: those they have no name in use
 * for yet that counts there.
 *
 * @param {any} git - GET /auth/profile/git
 * @returns {{ value: string, label: string, account: string, email?: string }[]}
 * Those their hosts confirmed, then one to type for each plain Git host
 */
export const freeAddresses = ({ accounts, profiles }) => {
  /** @type {{ key: string, onlyOn: string | null }[]} */
  const used = profiles
    .filter((/** @type {any} */ item) => item.confirmed)
    .map((/** @type {any} */ item) => ({
      key: keyOf(item.email),
      onlyOn: item.onlyOn,
    }));
  /** @type {{ value: string, label: string, account: string, email?: string }[]} */
  const options = [];

  // Where one counts everywhere comes first, and each is offered once.
  for (const account of accounts.toSorted(
    (/** @type {any} */ a, /** @type {any} */ b) =>
      Number(reachOf(a) !== null) - Number(reachOf(b) !== null)
  )) {
    const onlyOn = reachOf(account);

    for (const email of account.emails) {
      const key = keyOf(email);

      if (
        !used.some(
          item => item.key === key && [null, onlyOn].includes(item.onlyOn)
        )
      ) {
        used.push({ key, onlyOn });
        options.push({
          value: `${account.id} ${email}`,
          label: onlyOn ? `${email} (on ${onlyOn} only)` : email,
          account: account.id,
          email,
        });
      }
    }
  }

  return [
    ...options,
    ...accounts
      .filter((/** @type {any} */ account) => account.hostType === 'generic')
      .map((/** @type {any} */ account) => ({
        value: account.id,
        label: `Another one, on ${account.host} only`,
        account: account.id,
      })),
  ];
};

/**
 * Adds a name to commit as, with an address a host confirmed.
 *
 * @param {{ git: any, name: string, onDone: () => void }} props - GET
 * /auth/profile/git, the name to start with, and what is called when finished
 * or cancelled
 * @returns {Markup} The form
 */
export const NameForm = ({ git, name, onDone }) => {
  const options = freeAddresses(git);
  const [draft, setDraft] = useState({
    name,
    address: options[0]?.value ?? '',
    typed: '',
  });
  const chosen = options.find(option => option.value === draft.address);
  const email = chosen?.email ?? draft.typed.trim();
  const submit = useDialogSubmit(
    () =>
      api.post('/auth/profile/git/profiles', {
        name: draft.name.trim(),
        email,
        account: chosen?.account,
      }),
    onDone
  );

  return html`<${SubmitForm} submission=${submit}>
    <${TextField}
      label="Name"
      value=${draft.name}
      onInput=${(/** @type {string} */ value) => setDraft({ ...draft, name: value })}
      required=${true}
      error=${submit.errors.name}
    />
    <${SelectField}
      label="Address"
      value=${draft.address}
      onChange=${(/** @type {string} */ value) => setDraft({ ...draft, address: value })}
      options=${options}
      hint="Those your hosts confirmed as yours."
    />
    ${
      chosen && !chosen.email
        ? html`<${TextField}
            label="Your address"
            type="email"
            value=${draft.typed}
            onInput=${(/** @type {string} */ value) => setDraft({ ...draft, typed: value })}
            required=${true}
            error=${submit.errors.email}
            hint="This host cannot say which address is yours, so it counts only there."
          />`
        : null
    }
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <${CancelButton} onCancel=${onDone}>Cancel<//>
      <${SubmitButton}
        busy=${submit.busy}
        disabled=${!draft.name.trim() || !email}
        >Add<//
      >
    <//>
  <//>`;
};
