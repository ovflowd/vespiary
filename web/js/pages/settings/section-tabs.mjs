import { useLayoutEffect, useRef } from 'preact/hooks';

import { SchemaForm } from '../../components/schema-form.mjs';
import { TabLabel } from '../../components/tab-bar.mjs';
import { TabPanel, Tabs } from '../../components/tabs.mjs';
import { html } from '../../lib/html.mjs';
import {
  hostsSuffix,
  providerShown,
  useNodes,
} from '../../lib/provider-hosts.mjs';
import { navigate } from '../../lib/router.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import {
  entryForm,
  entryKeys,
  settingsPath,
} from '../../lib/settings-search.mjs';
import { useDraftBadges } from '../../lib/use-draft-form.mjs';
import { NotificationFields } from './notifications.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SectionMatches } from '../../lib/settings-search.mjs' */
/** @import { DraftForm } from '../../components/draft-status.mjs' */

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
  const dirty = useDraftBadges('settings');
  const tabs = entries.map(key => {
    const count = counts.get(key) ?? 0;
    const name = `${settingName(`${section}.${key}`)}${hostsSuffix(key, nodes)}`;
    const unsaved = dirty(section, key);
    return {
      id: `${section}-${key}`,
      text: name,
      label:
        count || unsaved
          ? html`<${TabLabel} name=${name}>
              ${count ? html`<span class="count">${count}<span class="sr-only">${count === 1 ? ' match' : ' matches'}</span></span>` : null}
              ${unsaved && html`<span class="count">Unsaved</span>`}
            <//>`
          : name,
    };
  });

  /**
   * @param {string} id - The tab picked
   * @returns {void} No value
   */
  const pick = id =>
    navigate(settingsPath(section, id.slice(section.length + 1), query), {
      replace: true,
      keepFocus: true,
    });

  return html`<${Tabs}
    primary
    label=${humanize(section)}
    tabs=${tabs}
    value=${`${section}-${open}`}
    onChange=${pick}
  />`;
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
  // Finish the redirect before another input can supersede this query.
  useLayoutEffect(() => {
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
 * search matched in the section. Returns the visible tabs, and the form and CLI
 * path for the active one.
 * @returns {{
 * nodes: ReturnType<typeof useNodes>;
 * entries: string[] | null;
 * open: string | null;
 * query: string;
 * target: ReturnType<typeof entryForm>;
 * path: string;
 * schema: object
 * }} Resolved settings tabs, active path, and the selected field schema
 */
export const useSectionTabs = ({ section, schema, tab, query, matches }) => {
  const nodes = useNodes(section === 'providers');
  const entries =
    entryKeys(schema, section)?.filter(
      key =>
        key === tab || matches?.entries.has(key) || providerShown(key, nodes)
    ) ?? null;

  const open = useOpenTab({ section, entries, tab, query, matches });

  const target = entryForm(schema, open);
  const path = target.key ? `${section}.${target.key}` : section;

  return { nodes, entries, open, query, target, path, schema };
};

/**
 * The fields of a section, or of its open entry behind one tab per entry.
 *
 * @param
 * {{ section: string, tabs: ReturnType<typeof useSectionTabs>, draft: DraftForm, matches?: SectionMatches }}
 * props - The section, tab state, edited values, change handler and matches
 * @returns {Markup} The fields
 */
export const SectionFields = ({ section, tabs, draft, matches }) => {
  const { open, entries, query, nodes, target, path } = tabs;
  const { key } = target;
  const fields =
    path === 'messaging.notifications'
      ? html`<${NotificationFields} draft=${draft} />`
      : html`<${SchemaForm}
          key=${open}
          section=${path}
          schema=${target.schema}
          value=${key ? draft.values[key] : draft.values}
          draftForm=${draft}
          root=${section}
          onChange=${key ? (/** @type {any} */ next) => draft.replace({ ...draft.values, [key]: next }) : draft.replace}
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
