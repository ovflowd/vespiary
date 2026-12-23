import { settingName } from './setting-names.mjs';
import {
  HINTS,
  humanize,
  MANAGED_ELSEWHERE,
  SECTION_DESCRIPTIONS,
} from './settings-labels.mjs';

/**
 * @typedef {object} SettingItem
 * @property {string} section - Its section, e.g. `providers`
 * @property {string | null} entry - The entry tab it is in, e.g. `claude`, or
 * null in a section without tabs
 * @property {string} path - Dotted path, e.g. `providers.claude.extraArgs`
 * @property {string} own - Its own text, lowercased: key, label and help
 * @property {string} context - Where it is, lowercased: the names of its
 * section, entry and parent fieldsets
 */

/**
 * @typedef {object} SectionMatches
 * @property {number} count - How many of its settings match
 * @property {Map<string, number>} entries - Its entry tabs with a match, in
 * order, and how many of their settings match
 * @property {boolean} named - Whether its name or description, or the name of
 * one of its entries, matches
 */

/**
 * @typedef {object} SettingsMatches
 * @property {Set<string>} paths - Paths of the matching settings
 * @property {Map<string, SectionMatches>} sections - The sections with a
 * match, in order
 * @property {number} total - How many settings match
 */

/**
 * Whether a JSON Schema is an object with named properties.
 *
 * @param {any} schema - A JSON Schema
 * @returns {boolean} True for an object of known keys
 */
const isGroup = schema =>
  schema?.type === 'object' &&
  schema.properties !== null &&
  typeof schema.properties === 'object';

/**
 * Give each top-level group a tab when there are at least two editable groups
 * or a direct Tunnel link. Keep standalone settings together under General.
 *
 * @param {any} schema - The section's JSON Schema
 * @param {string} [section] - The settings section
 * @returns {string[] | null} Tab keys, or null for a single form
 */
export const entryKeys = (schema, section) => {
  const children = Object.entries(schema?.properties ?? {});
  const groups = children
    .filter(([, child]) => isGroup(child))
    .map(([key]) => key);
  const editable = groups.filter(
    key => !MANAGED_ELSEWHERE[`${section}.${key}`]
  );
  if (
    (editable.length < 2 && !groups.includes('tunnel')) ||
    (groups.includes('general') && groups.length < children.length)
  ) {
    return null;
  }

  if (groups.length === children.length) {
    return groups;
  }
  return section === 'orchestrator' || section === 'swarm'
    ? ['general', ...groups]
    : [...groups, 'general'];
};

/**
 * Resolve a tab to the schema and key it edits. General edits a subset
 * of the section itself.
 *
 * @param {any} schema - The section schema
 * @param {string | null} entry - The selected tab
 * @returns {{ key: string | null, schema: any }} The form target
 */
export const entryForm = (schema, entry) => {
  if (!entry || isGroup(schema.properties[entry])) {
    return { key: entry, schema: entry ? schema.properties[entry] : schema };
  }

  const properties = Object.fromEntries(
    Object.entries(schema.properties).filter(([, child]) => !isGroup(child))
  );

  return { key: null, schema: { ...schema, properties } };
};

/**
 * The path of every value a form edits, for the command line.
 *
 * @param {any} schema - The form's schema
 * @param {string} path - Its own path
 * @returns {string[]} e.g. `swarm.maxAttempts`
 */
export const settingPaths = (schema, path) =>
  Object.entries(schema?.properties ?? {}).flatMap(([key, child]) =>
    isGroup(child) ? settingPaths(child, `${path}.${key}`) : [`${path}.${key}`]
  );

/**
 * The words a name is found by: the key and its label.
 *
 * @param {string} key - A settings key
 * @returns {string} The key and its label
 */
const namesOf = key => `${key}\n${humanize(key)}`;

/**
 * Lists every setting under a schema node, fieldsets included.
 *
 * @param {any} schema - The node
 * @param {string[]} keys - Its path inside the section
 * @param {{ section: string, entry: string | null }} where - Its section and
 * entry tab
 * @param {SettingItem[]} items - Receives the settings
 * @returns {void}
 */
const collect = (schema, keys, where, items) => {
  const parents = [where.section, ...keys];
  if (where.entry && !keys.includes(where.entry)) {
    parents.push(where.entry);
  }
  const context = parents.map(namesOf).join('\n');
  for (const [key, child] of Object.entries(schema?.properties ?? {})) {
    const path = [where.section, ...keys, key].join('.');
    items.push({
      ...where,
      path,
      own: `${namesOf(key)}\n${settingName(path)}\n${HINTS[path] ?? ''}`.toLowerCase(),
      context: context.toLowerCase(),
    });
    if (isGroup(child)) {
      collect(child, [...keys, key], where, items);
    }
  }
};

/**
 * Every setting of every section, to search through.
 *
 * @param {Record<string, any>} sections - JSON Schema by section, from GET
 * /settings/schema
 * @returns {SettingItem[]} The settings, in form order
 */
export const settingsIndex = sections => {
  /** @type {SettingItem[]} */
  const items = [];
  for (const [section, schema] of Object.entries(sections)) {
    const entries = entryKeys(schema, section);
    if (!entries) {
      collect(schema, [], { section, entry: null }, items);
      continue;
    }

    for (const entry of entries) {
      const form = entryForm(schema, entry);
      collect(
        form.schema,
        form.key ? [form.key] : [],
        { section, entry },
        items
      );
    }
  }

  return items;
};

/**
 * The words of a search, lowercased.
 *
 * @param {string} query - What was typed
 * @returns {string[]} Its words
 */
const termsOf = query => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Whether a word is in a setting's own text. A word with a dot, like
 * `providers.claude`, matches its path too.
 *
 * @param {SettingItem} item - The setting
 * @param {string} term - The word
 * @returns {boolean} True when found
 */
const inOwn = (item, term) =>
  item.own.includes(term) ||
  (term.includes('.') && item.path.toLowerCase().includes(term));

/**
 * Whether a setting has every word of a search, in its own text or in the
 * names of where it is, and at least one in its own text: `claude extra`
 * finds Extra Args of Claude, while `claude` alone finds the Claude tab, not
 * each of its fields.
 *
 * @param {SettingItem} item - The setting
 * @param {string[]} terms - The words
 * @returns {boolean} True when it matches
 */
const matchesItem = (item, terms) =>
  terms.some(term => inOwn(item, term)) &&
  terms.every(term => inOwn(item, term) || item.context.includes(term));

/**
 * Whether a text has every word of a search.
 *
 * @param {string} text - The text
 * @param {string[]} terms - The words
 * @returns {boolean} True when it has them all
 */
const hasAll = (text, terms) => {
  const lower = text.toLowerCase();

  return terms.every(term => lower.includes(term));
};

/**
 * The settings and sections a search matches, by section name, label, help
 * text or key path.
 *
 * @param {SettingItem[]} items - Every setting, from `settingsIndex`
 * @param {string[]} sections - Every section, in menu order
 * @param {string} query - What was typed
 * @returns {SettingsMatches | null} The matches, or null for an empty search
 */
export const searchSettings = (items, sections, query) => {
  const terms = termsOf(query);
  if (terms.length === 0) {
    return null;
  }

  /** @type {Map<string, SectionMatches>} */
  const found = new Map();
  /** @type {Set<string>} */
  const paths = new Set();
  const phrase = terms.join(' ');
  for (const section of sections) {
    // A section name repeated in help text gives no hint which tab to open.
    if (
      [section, humanize(section)].some(name => name.toLowerCase() === phrase)
    ) {
      found.set(section, { count: 0, entries: new Map(), named: true });
      continue;
    }

    const hits = items.filter(
      item => item.section === section && matchesItem(item, terms)
    );
    const tabs = [
      ...new Set(
        items.flatMap(item =>
          item.section === section && item.entry ? [item.entry] : []
        )
      ),
    ];
    const namedTabs = tabs.filter(entry => {
      const name = namesOf(entry).toLowerCase();

      return (
        terms.some(term => name.includes(term)) &&
        hasAll(`${namesOf(section)}\n${name}`, terms)
      );
    });
    const named =
      namedTabs.length > 0 ||
      hasAll(
        `${namesOf(section)}\n${SECTION_DESCRIPTIONS[section] ?? ''}`,
        terms
      );
    if (hits.length === 0 && !named) {
      continue;
    }

    for (const hit of hits) {
      paths.add(hit.path);
    }

    /** @type {Map<string, number>} */
    const entries = new Map();
    for (const entry of tabs) {
      const count = hits.filter(hit => hit.entry === entry).length;
      if (count > 0 || namedTabs.includes(entry)) {
        entries.set(entry, count);
      }
    }

    found.set(section, { count: hits.length, entries, named });
  }

  return { paths, sections: found, total: paths.size };
};

/**
 * The dashboard path of a settings section, or of one of its entry tabs, the
 * search kept.
 *
 * @param {string} section - The section
 * @param {string | null} [entry] - The entry tab
 * @param {string} [query] - The search
 * @returns {string} The path
 */
export const settingsPath = (section, entry, query) => {
  const parts = [section, entry ?? ''].filter(Boolean);
  const path = `/settings/${parts.map(encodeURIComponent).join('/')}`;

  return query ? `${path}?q=${encodeURIComponent(query)}` : path;
};

/**
 * A count and a noun, plural unless the count is one.
 *
 * @param {number} count - The count
 * @param {string} noun - The noun
 * @returns {string} `1 setting`, `2 settings`
 */
const counted = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * What a search found, in words. A section can match by its name or
 * description alone, with none of its settings matched, so those are counted
 * apart.
 *
 * @param {SettingsMatches | null} matches - The matches
 * @returns {string} The summary, empty when nothing is searched
 */
export const matchSummary = matches => {
  if (!matches) {
    return '';
  }

  if (matches.sections.size === 0) {
    return 'No settings match.';
  }

  const withSettings = [...matches.sections.values()].filter(
    section => section.count > 0
  ).length;
  const byName = matches.sections.size - withSettings;
  if (withSettings === 0) {
    return `${counted(byName, 'section')} ${byName === 1 ? 'matches' : 'match'}.`;
  }

  const settings = `${counted(matches.total, 'setting')} in ${counted(withSettings, 'section')}`;
  if (byName === 0) {
    return `${settings}.`;
  }

  return `${settings}. ${byName === 1 ? '1 more section matches' : `${byName} more sections match`}.`;
};
