import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { FormActions, FormLock } from '../../components/fields.mjs';
import { SchemaForm } from '../../components/schema-form.mjs';
import { TabBar, TabLabel } from '../../components/tab-bar.mjs';
import { TabPanel } from '../../components/tabs.mjs';
import { ErrorNotice, FormError, Loading, Time } from '../../components/ui.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import {
  hostsSuffix,
  providerShown,
  useNodes,
} from '../../lib/provider-hosts.mjs';
import { navigate } from '../../lib/router.mjs';
import { humanize, MANAGED_ELSEWHERE } from '../../lib/settings-labels.mjs';
import {
  entryForm,
  entryKeys,
  settingsPath,
} from '../../lib/settings-search.mjs';
import { loadSection, needsForce, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { offerRestart } from '../orchestrator/switch-form.mjs';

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

  // Apply the stored values before the unlocked form can accept input again.
  useLayoutEffect(() => {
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
  const redirect = useRef(
    /** @type {{ from: string, to: string } | null} */ (null)
  );
  useEffect(() => {
    if (!open) {
      return;
    }

    // A manual tab change supersedes the last search redirect.
    if (redirect.current?.to !== open) {
      redirect.current = null;
    }
    const prefix = query.trim().toLowerCase();
    const typingSection = [section, humanize(section)].some(name =>
      name.toLowerCase().startsWith(prefix)
    );
    const first = typingSection
      ? undefined
      : matches?.entries.keys().next().value;
    const original = redirect.current?.from ?? open;
    if (first && matches?.entries.has(open)) {
      return;
    }
    const next = first ?? original;
    if (next !== open) {
      redirect.current =
        next === original ? null : { from: original, to: next };
      navigate(settingsPath(section, next, query), {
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
 * {{ section: string, schema: any, tab?: string, query: string, matches?: SectionMatches }}
 * props - The section, its JSON Schema, the tab the path names and what the
 * search matched in the section
 * @returns The visible tabs and the form and CLI path for the active tab
 */
export const useSectionTabs = ({ section, schema, tab, query, matches }) => {
  const nodes = useNodes(section === 'providers');
  const entries =
    entryKeys(schema)?.filter(
      key =>
        key === tab || matches?.entries.has(key) || providerShown(key, nodes)
    ) ?? null;

  const open = useOpenTab({ section, entries, tab, query, matches });

  const target = entryForm(schema, open);
  const path = target.key ? `${section}.${target.key}` : section;

  return { nodes, entries, open, query, target, path };
};

/**
 * The fields of a section, or of its open entry behind one tab per entry.
 *
 * @param
 * {{ section: string, tabs: ReturnType<typeof useSectionTabs>, draft: any, edit: (next: any) => void, matches?: SectionMatches }}
 * props - The section, tab state, edited values, change handler and matches
 * @returns {Markup} The fields
 */
const SectionFields = ({ section, tabs, draft, edit, matches }) => {
  const { open, entries, query, nodes, target, path } = tabs;
  const { key } = target;
  const fields = html`<${SchemaForm}
    key=${open}
    section=${path}
    schema=${target.schema}
    value=${key ? draft[key] : draft}
    onChange=${key ? (/** @type {any} */ next) => edit({ ...draft, [key]: next }) : edit}
  />`;
  if (!open || !entries) {
    return fields;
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
    <${TabPanel} id=${`${section}-${open}`}> ${fields} <//>
  </div>`;
};

/**
 * Counts notification channels in the draft, including the built-in chat
 * when no saved channel already has its id.
 *
 * @param {{channels: {id:string,enabled:boolean}[], web:{enabled:boolean}}} draft - Messaging settings
 * @returns {Markup} The count
 */
const notificationReach = ({ channels, web }) => {
  const builtIn =
    web.enabled && !channels.some(channel => channel.id === 'web');
  const count =
    channels.filter(channel => channel.enabled).length + Number(builtIn);
  return html`<p>
    Notifications reach
    ${plural(count, 'chat channel')}${builtIn ? ', including the dashboard chat' : ''}.
  </p>`;
};

/**
 * @param {any} previous - Stored section
 * @param {any} draft - Newly saved section
 */
const restartChanges = async (previous, draft) => {
  for (const target of [{ ...draft, id: 'main' }, ...draft.instances]) {
    const old =
      target.id === 'main'
        ? previous
        : previous.instances.find(
            (/** @type {any} */ row) => row.id === target.id
          );
    if (
      target.enabled &&
      ['provider', 'model', 'effort', 'mode'].some(
        key => target[key] !== old?.[key]
      )
    ) {
      await offerRestart(target.id);
    }
  }
};

/**
 * Edits one settings section with the form generated from its schema. A
 * section with several groups shows one tab per group and saves as a whole.
 *
 * @param
 * {{ section: string, tabs: ReturnType<typeof useSectionTabs>, matches?: SectionMatches }}
 * props - The section, its tab state and its search matches
 * @returns {Markup} The form
 */
export const SectionEditor = ({ section, tabs, matches }) => {
  const { entry, draft, dirty, edit, discard, saved } =
    useSectionDraft(section);
  const form = useSubmit(
    async () => {
      await saveSection(section, withoutManaged(section, draft), entry.data);
      toast(`${humanize(section)} settings saved.`, 'ok');
      const previous = entry.data?.value;
      await saved();
      if (section === 'orchestrator' && previous) {
        await restartChanges(previous, draft);
      }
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
  const reset = () =>
    form.run(async () => {
      const done = await resetSection(section);
      if (done) {
        await saved();
      }
    });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      ${entry.data?.updatedBy ? html`<p class="muted small">Changed by ${entry.data.updatedBy}, <${Time} at=${entry.data.updatedAt} /></p>` : null}
      ${section === 'messaging' ? notificationReach(draft) : null}
      ${section === 'orchestrator' ? html`<p class="muted">Each orchestrator’s model selection takes effect on restart.</p>` : null}
      <${SectionFields}
        section=${section}
        tabs=${tabs}
        draft=${draft}
        edit=${edit}
        matches=${matches}
      />
      <${FormError} message=${form.error} />
      <${SectionActions}
        section=${section}
        dirty=${dirty}
        busy=${form.busy}
        onReset=${reset}
        onDiscard=${discard}
      />
    <//>
  </form>`;
};
