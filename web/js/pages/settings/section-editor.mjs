import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields.mjs';
import { SchemaForm } from '../../components/schema-form.mjs';
import { TabBar, TabLabel } from '../../components/tab-bar.mjs';
import { TabPanel } from '../../components/tabs.mjs';
import { ErrorNotice, FormError, Loading, Time } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import {
  hostsSuffix,
  providerShown,
  useNodes,
} from '../../lib/provider-hosts.mjs';
import { navigate } from '../../lib/router.mjs';
import { humanize, MANAGED_ELSEWHERE } from '../../lib/settings-labels.mjs';
import { entryKeys, settingsPath } from '../../lib/settings-search.mjs';
import { loadSection, needsForce, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup, Resource, SettingsEntry } from '../../types.d.ts' */
/** @import { SectionMatches } from '../../lib/settings-search.mjs' */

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
 * Who changed a section last, and the CLI commands that read and change it.
 *
 * @param {{ path: string, entry: any }} props - The section, or the entry
 * shown, and its GET /settings/:section
 * @returns {Markup} The note
 */
const SectionNote = ({ path, entry }) =>
  html`<p class="muted small">
    ${entry?.updatedBy ? html`Changed by ${entry.updatedBy} <${Time} at=${entry.updatedAt} />. ` : null}From
    the CLI: <code>vespiary config get ${path}</code>,
    <code>vespiary config set ${path}.${'<key> <value>'}</code>.
  </p>`;

/**
 * One tab per entry of a section edited per entry, such as per provider,
 * each with the number of its settings a search matched. A provider only
 * some nodes run names them.
 *
 * @param
 * {{ section: string, entries: string[], open: string, counts: Map<string, number>, query: string, nodes: any[] | null }}
 * props - The section, its entries, the open one, matches per entry, the
 * search and the cluster's nodes
 * @returns {Markup} The tab row
 */
const EntryTabs = ({ section, entries, open, counts, query, nodes }) => {
  const tabs = entries.map(key => {
    const count = counts.get(key) ?? 0;
    const name = `${humanize(key)}${hostsSuffix(key, nodes)}`;

    return {
      id: `${section}-${key}`,
      label: count
        ? html`<${TabLabel} name=${name}
            ><span class="count"
              >${count}<span class="sr-only"
                >${count === 1 ? ' match' : ' matches'}</span
              ></span
            ><//
          >`
        : name,
    };
  });

  /** @param {string} id - The tab picked */
  const pick = id =>
    navigate(settingsPath(section, id.slice(section.length + 1), query), {
      replace: true,
      keepFocus: true,
    });

  return html`<${TabBar}
    label=${humanize(section)}
    tabs=${tabs}
    value=${`${section}-${open}`}
    onChange=${pick}
  />`;
};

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
 * The entry tab to show: the one the path names, else the first. A search
 * that matches nothing in it opens the first tab it matches.
 *
 * @param
 * {{ section: string, entries: string[] | null, tab?: string, query: string, matches?: SectionMatches }}
 * props - The section, its entries, the tab the path names, the search and
 * what it matched in the section
 * @returns {string | null} The open entry, or null for a section without tabs
 */
const useOpenTab = ({ section, entries, tab, query, matches }) => {
  const open =
    entries && tab && entries.includes(tab) ? tab : (entries?.[0] ?? null);
  useEffect(() => {
    const first = matches?.entries.keys().next().value;
    if (open && first && !matches?.entries.has(open)) {
      navigate(settingsPath(section, first, query), {
        replace: true,
        keepFocus: true,
      });
    }
  }, [section, query]);

  return open;
};

/**
 * The entries of a section to give a tab. A provider no node can run has
 * none, unless the path or the search leads to it; its settings stay stored.
 *
 * @param
 * {{ section: string, schema: any, tab?: string, matches?: SectionMatches }}
 * props - The section, its JSON Schema, the tab the path names and what the
 * search matched in the section
 * @returns {{ nodes: any[] | null, entries: string[] | null }} The cluster's
 * nodes, and the entries, or null for a section without tabs
 */
const useEntries = ({ section, schema, tab, matches }) => {
  const nodes = useNodes(section === 'providers');
  const entries =
    entryKeys(schema)?.filter(
      key =>
        key === tab || matches?.entries.has(key) || providerShown(key, nodes)
    ) ?? null;

  return { nodes, entries };
};

/**
 * The fields of a section, or of its open entry behind one tab per entry.
 *
 * @param
 * {{ section: string, schema: any, draft: any, edit: (next: any) => void, open: string | null, entries: string[] | null, query: string, matches?: SectionMatches, nodes: any[] | null }}
 * props - The section, its schema, the edited values and their change
 * handler, the open entry, every entry shown, the search, its matches here
 * and the cluster's nodes
 * @returns {Markup} The fields
 */
const SectionFields = ({
  section,
  schema,
  draft,
  edit,
  open,
  entries,
  query,
  matches,
  nodes,
}) => {
  if (!open || !entries) {
    return html`<${SchemaForm}
      section=${section}
      schema=${schema}
      value=${draft}
      onChange=${edit}
    />`;
  }

  return html`<div>
    <${EntryTabs}
      section=${section}
      entries=${entries}
      open=${open}
      counts=${matches?.entries ?? new Map()}
      query=${query}
      nodes=${nodes}
    />
    <${TabPanel} id=${`${section}-${open}`}>
      <${SchemaForm}
        key=${open}
        section=${`${section}.${open}`}
        schema=${schema.properties[open]}
        value=${draft[open]}
        onChange=${(/** @type {any} */ next) => edit({ ...draft, [open]: next })}
      />
    <//>
  </div>`;
};

/**
 * Edits one settings section with the form generated from its schema. A
 * section made of entries of one kind, such as providers, shows one tab per
 * entry; the section is still saved as a whole.
 *
 * @param
 * {{ section: string, schema: any, tab?: string, query?: string, matches?: SectionMatches }}
 * props - The section, its JSON Schema, the entry tab the path names, the
 * search, and what it matched in the section
 * @returns {Markup} The form
 */
export const SectionEditor = ({
  section,
  schema,
  tab,
  query = '',
  matches,
}) => {
  const { nodes, entries } = useEntries({ section, schema, tab, matches });
  const open = useOpenTab({ section, entries, tab, query, matches });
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
    <${SectionNote}
      path=${open ? `${section}.${open}` : section}
      entry=${entry.data}
    />
    <${SectionFields}
      section=${section}
      schema=${schema}
      draft=${draft}
      edit=${edit}
      open=${open}
      entries=${entries}
      query=${query}
      matches=${matches}
      nodes=${nodes}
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
