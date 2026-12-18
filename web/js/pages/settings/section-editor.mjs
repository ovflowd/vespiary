import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields.mjs';
import { SchemaForm } from '../../components/schema-form.mjs';
import { ErrorNotice, FormError, Loading, Time } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { humanize, MANAGED_ELSEWHERE } from '../../lib/settings-labels.mjs';
import { loadSection, needsForce, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup, Resource, SettingsEntry } from '../../types.d.ts' */

/** Sections whose reset would also wipe things configured elsewhere. */
const NO_RESET = new Set(['messaging']);

/**
 * What to tell the user when saving failed: a conflict, the invalid fields, or
 * the error itself.
 *
 * @param {unknown} caught - What the save threw
 * @param {string} section - The settings section
 * @returns {string} The error text
 */
const saveErrorText = (caught, section) => {
  if (needsForce(caught)) {
    return /** @type {Error} */ (caught).message;
  }

  if (caught instanceof ApiError && caught.status === 409) {
    return 'Someone else changed these settings since you opened them. Reload to see their version, then make your change again.';
  }

  if (caught instanceof ApiError && Array.isArray(caught.details)) {
    const issues = caught.details.map(
      issue => `${[section, ...(issue.path ?? [])].join('.')}: ${issue.message}`
    );

    return `${caught.message}: ${issues.join('; ')}`;
  }

  return /** @type {Error} */ (caught).message;
};

/**
 * Describes a failed save of a section.
 *
 * @param {string} section - The settings section
 * @returns {(caught: unknown) => string} Turns what the save threw into the
 * error text
 */
const errorDescriber = section => caught => saveErrorText(caught, section);

/**
 * A section's values without the fields edited on other pages.
 *
 * @param {string} section - The settings section
 * @param {Record<string, unknown>} draft - The edited values
 * @returns {Record<string, unknown>} The patch to send
 */
const withoutManaged = (section, draft) =>
  Object.fromEntries(
    Object.entries(draft).filter(
      ([key]) => !MANAGED_ELSEWHERE[`${section}.${key}`]
    )
  );

/**
 * Resets a section to its defaults after a confirmation.
 *
 * @param {string} section - The settings section
 * @returns {Promise<boolean>} True once reset
 */
const resetSection = async section => {
  const ok = await confirmAction({
    title: `Reset ${humanize(section)} to defaults?`,
    body: 'Every value in this section goes back to its default.',
    confirmLabel: 'Reset',
    danger: true,
  });
  if (!ok) {
    return false;
  }

  try {
    await api.put(`/settings/${encodeURIComponent(section)}`, {});
    toast(`${humanize(section)} settings reset.`, 'ok');

    return true;
  } catch (caught) {
    toast(/** @type {Error} */ (caught).message, 'danger');
    return false;
  }
};

/**
 * Saves a section's edits, asking first when the daemon says the change
 * ends live work, then saving it again confirmed.
 *
 * @param {string} section - The settings section
 * @param {Record<string, unknown>} patch - The edits
 * @param {SettingsEntry | null | undefined} stored - The version they were
 * made on
 * @returns {Promise<void>}
 */
const saveSection = async (section, patch, stored) => {
  try {
    await patchSection(section, patch, stored?.version);
  } catch (caught) {
    if (!needsForce(caught)) {
      throw caught;
    }

    const ok = await confirmAction({
      title: `Save ${humanize(section)}?`,
      body: `${/** @type {Error} */ (caught).message}.`,
      confirmLabel: 'Save anyway',
      danger: true,
    });

    if (!ok) {
      throw caught;
    }

    await patchSection(section, patch, stored?.version, { force: true });
  }
};

/**
 * Version, last change and the CLI commands of a section.
 *
 * @param {{ section: string, entry: any }} props - The section and its GET
 * /settings/:section
 * @returns {Markup} The note
 */
const SectionNote = ({ section, entry }) =>
  html`<p class="muted small">
    Version
    ${entry?.version}${entry?.updatedBy ? html` · changed by ${entry.updatedBy} <${Time} at=${entry.updatedAt} />` : null}.
    From the CLI: <code>vespiary config get ${section}</code>,
    <code>vespiary config set ${section}.${'<key> <value>'}</code>.
  </p>`;

/**
 * Reset, discard and save buttons of a section.
 *
 * @param
 * {{ section: string, dirty: boolean, busy: boolean, onReset: () => Promise<void>, onDiscard: () => void }}
 * props - The section, whether it has unsaved edits, whether it saves, and the
 * reset and discard actions
 * @returns {Markup} The action row
 */
const SectionActions = ({ section, dirty, busy, onReset, onDiscard }) =>
  html`<${FormActions}>
    ${NO_RESET.has(section) ? null : html`<button type="button" class="ghost" onClick=${onReset}>Reset to defaults</button>`}
    <button type="button" onClick=${onDiscard} disabled=${!dirty}>
      Discard changes
    </button>
    <button
      type="submit"
      class="primary"
      disabled=${busy || !dirty}
      aria-busy=${busy ? 'true' : undefined}
    >
      Save ${humanize(section)}
    </button>
  <//>`;

/**
 * The stored values of a section and the edited copy, which follows the stored
 * one while unchanged.
 *
 * @param {string} section - The settings section
 * @returns
 * {{ entry: Resource<SettingsEntry>, draft: any, dirty: boolean, edit: (next: any) => void, discard: () => void, saved: () => Promise<void> }}
 * The stored entry, the edited values, whether they differ, and the edit,
 * discard and after-save actions
 */
const useSectionDraft = section => {
  const entry = useResource(() => loadSection(section), [section], {
    events: ['settings.changed'],
  });
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (entry.data && !dirty) {
      setDraft(structuredClone(entry.data.value));
    }
  }, [entry.data]);

  /** @param {any} next - The edited values */
  const edit = next => {
    setDraft(next);
    setDirty(true);
  };
  /** Drops the edits and reloads. */
  const discard = () => {
    setDirty(false);
    setDraft(structuredClone(entry.data?.value));
    void entry.reload();
  };
  /** Marks the edits as stored and reloads. */
  const saved = async () => {
    setDirty(false);
    await entry.reload();
  };

  return { entry, draft, dirty, edit, discard, saved };
};

/**
 * Edits one settings section with the form generated from its schema.
 *
 * @param {{ section: string, schema: any }} props - The section and its JSON
 * Schema
 * @returns {Markup} The form
 */
export const SectionEditor = ({ section, schema }) => {
  const { entry, draft, dirty, edit, discard, saved } =
    useSectionDraft(section);
  const form = useSubmit(
    async () => {
      await saveSection(section, withoutManaged(section, draft), entry.data);
      toast(`${humanize(section)} settings saved.`, 'ok');
      await saved();
    },
    { describe: errorDescriber(section) }
  );

  if (entry.loading || !draft) {
    return html`<${ErrorNotice}
        error=${entry.error}
        retry=${entry.reload}
      />${entry.error ? null : html`<${Loading} />`}`;
  }

  /** Resets the section, then reloads it. */
  const reset = async () => {
    const done = await resetSection(section);
    if (done) {
      await saved();
    }
  };

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${SectionNote} section=${section} entry=${entry.data} />
    <${SchemaForm}
      section=${section}
      schema=${schema}
      value=${draft}
      onChange=${edit}
    />
    <${FormError} message=${form.error} />
    <${SectionActions}
      section=${section}
      dirty=${dirty}
      busy=${form.busy}
      onReset=${reset}
      onDiscard=${discard}
    />
  </form>`;
};
