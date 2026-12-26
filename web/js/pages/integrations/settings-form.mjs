import { useContext, useLayoutEffect } from 'preact/hooks';

import { DraftStatus } from '../../components/draft-status.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  bindDraftForm,
  draftFields,
  DraftSession,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Markup, Submission } from '../../types.d.ts' */
/** @typedef {ReturnType<typeof useDraftForm>} Edits */

const KEY = 'integration-settings';

/**
 * Says an account is saved.
 *
 * @param {{ label: string }} account - The account
 * @returns {void}
 */
const announce = ({ label }) => toast(`${label} saved.`, 'ok');

/**
 * @typedef {object} SettingsOptions
 * @property {any} record - The account or file remote as stored
 * @property {(record: any) => Record<string, any>} valuesOf - What the form
 * shows of it, and for a credential the address it goes to
 * @property {(record: any, edited: Record<string, any>) => Promise<any>} send -
 * Sends the edited values and returns the changed record
 * @property {string[]} [secrets] - The fields that hold a credential
 * @property {(record: any) => void} [onSaved] - Says it is saved
 * @property {() => Promise<void>} reload - Reloads the page's data
 */

/**
 * Drops what was typed but must not be sent any more: into a field that went
 * away meanwhile, and a credential for an address that changed since, or it
 * would go to a server it was not entered for.
 *
 * @param {Edits} edits - The form's values
 * @param {string[]} secrets - The fields that hold a credential
 * @returns {void}
 */
const useDropOutdated = (edits, secrets) => {
  // A save of one's own changes the address too.
  const outdated = edits.busy
    ? []
    : edits.conflicts.filter(
        path => secrets.includes(path) || edits.serverValue[path] === undefined
      );

  useLayoutEffect(() => {
    for (const path of outdated) {
      edits.useTheirs(path);
    }
    if (outdated.some(path => edits.serverValue[path] !== undefined)) {
      toast(
        'The address changed elsewhere, so the credential typed for it was cleared.',
        'danger'
      );
    }
  }, [outdated.join()]);
};

/**
 * Shows a stored credential as an empty field, takes an emptied one as not
 * edited, and leaves no choice about one that is dropped.
 *
 * @param {Edits} edits - The form's values
 * @param {string[]} secrets - The fields that hold a credential
 * @returns {Edits} The values and setters for the fields
 */
const hideStored = (edits, secrets) => {
  const shown = Object.entries(edits.values).map(([path, value]) => [
    path,
    secrets.includes(path) && value === edits.serverValue[path] ? '' : value,
  ]);
  /**
   * @param {string} path - The field
   * @returns {(value: any) => void} The change handler of that field.
   */
  const set = path => (/** @type {any} */ value) =>
    secrets.includes(path) && !value
      ? edits.useTheirs(path)
      : edits.set(path)(value);

  return {
    ...edits,
    values: Object.fromEntries(shown),
    set,
    conflicts: edits.conflicts.filter(path => !secrets.includes(path)),
  };
};

/**
 * The settings of one account or file remote as a form. Only what was edited
 * is sent, so a change made elsewhere is not put back.
 *
 * @param {SettingsOptions} options - The record and how it is changed
 * @returns {{ edits: Edits, form: Submission }} The values with their setters,
 * and the submit state
 */
export const useSettingsForm = ({
  record,
  valuesOf,
  send,
  secrets = [],
  onSaved = announce,
  reload,
}) => {
  const stored = valuesOf(record);
  const edits = useDraftForm({
    key: KEY,
    entityId: record.id,
    serverValue: stored,
    fields: draftFields(stored, secrets),
  });
  useDropOutdated(edits, secrets);
  const form = useSubmit(async () => {
    /** @type {any} */
    let changed = null;
    await edits.save(async ({ patch }) => {
      changed = await send(record, patch);

      return { value: valuesOf(changed) };
    });
    if (changed) {
      onSaved(changed);
      await reload();
    }
  });

  return { edits: hideStored(edits, secrets), form };
};

/**
 * Drops what was typed into the settings of a removed account or remote.
 * Nobody can save it any more, and the dashboard would warn of unsaved changes
 * for as long as the tab is open.
 *
 * @returns {(id: string) => void} Drops it for one id
 */
export const useDropSettings = () => {
  const session = useContext(DraftSession);

  return id =>
    bindDraftForm(session, {
      key: KEY,
      entityId: id,
      serverValue: {},
      fields: {},
    }).discard();
};

/**
 * The form around the fields: what changed elsewhere, the error and Save.
 *
 * @param {{ edits: Edits, form: Submission, children: Markup }} props - What
 * `useSettingsForm` returns, and the fields
 * @returns {Markup} The form
 */
export const SettingsForm = ({ edits, form, children }) =>
  html`<form class="form" onSubmit=${form.onSubmit}>
    ${children}
    <${DraftStatus} form=${edits} />
    <${FormFooter}
      busy=${form.busy}
      disabled=${!edits.dirty}
      label="Save"
      error=${form.error}
    />
  </form>`;
