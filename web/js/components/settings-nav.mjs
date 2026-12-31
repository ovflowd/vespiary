import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { matchSummary } from '../lib/settings-search.mjs';
import { useDraftBadges } from '../lib/use-draft-form.mjs';
import { countWords } from './count-label.mjs';
import { Tabs } from './tabs.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { SettingsMatches } from '../lib/settings-search.mjs' */

/**
 * Whether a key press is typing, in a field or an editable element, rather
 * than a shortcut.
 *
 * @param {EventTarget | null} target - Where the key was pressed
 * @returns {boolean} True when typing
 */
const isTyping = target => {
  const element = /** @type {HTMLElement | null} */ (target);

  return (
    element?.isContentEditable === true ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(element?.tagName ?? '')
  );
};

/**
 * Focuses an input when `/` is pressed anywhere but in a field.
 *
 * @param {{ current: HTMLInputElement | null }} input - The input
 * @returns {void}
 */
const useSlashFocuses = input => {
  useEffect(() => {
    /** @param {KeyboardEvent} event - A key pressed on the page */
    const onKey = event => {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isTyping(event.target)
      ) {
        return;
      }

      event.preventDefault();
      input.current?.focus();
    };
    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, []);
};

/**
 * The search box of the settings menu. `/` focuses it and Escape clears it.
 * What it found is announced.
 *
 * @param
 * {{ query: string, onQuery: (query: string) => void, matches: SettingsMatches | null }}
 * props - The search, its change handler and what it matched
 * @returns {Markup} The search box
 */
export const SettingsSearch = ({ query, onQuery, matches }) => {
  const input = useRef(/** @type {HTMLInputElement | null} */ (null));
  useSlashFocuses(input);

  /** @param {KeyboardEvent} event - A key pressed in the box */
  const onKeyDown = event => {
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      onQuery('');
    }
  };

  return html`<div class="settings-search" role="search">
    <label for="settings-search" class="sr-only">Search settings</label>
    <input
      id="settings-search"
      ref=${input}
      type="search"
      placeholder="Search settings"
      autocomplete="off"
      spellcheck=${false}
      aria-keyshortcuts="/"
      value=${query}
      onInput=${(/** @type {Event} */ event) => onQuery(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
      onKeyDown=${onKeyDown}
    />
    <p class="small muted" role="status">${matchSummary(matches)}</p>
  </div>`;
};

const AREAS = {
  General: ['instance', 'dashboard'],
  Agents: ['orchestrator', 'swarm', 'executor'],
  Integrations: ['providers', 'messaging', 'runners'],
  Git: ['gitPolicy', 'mergeQueue', 'landing'],
  Access: ['security', 'requests', 'standingApprovals'],
  Maintenance: ['janitor', 'updates', 'cluster'],
};

/**
 * The menu scrolls by itself on a low screen, and has to show the open section.
 *
 * @param {string} section - The open section
 * @returns {void}
 */
const revealSection = section => {
  const tab = document.querySelector(`#tab-settings-${section}`);
  const menu = tab?.closest('.settings-sidebar');
  if (tab && menu) {
    const { top, bottom } = tab.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    menu.scrollTop +=
      Math.min(0, top - box.top) + Math.max(0, bottom - box.bottom);
  }
};

/**
 * The settings sections, the open section and those a search matched,
 * each with how many of its settings match.
 *
 * @param
 * {{ names: string[], current: string, matches: SettingsMatches | null, onChange: (section: string) => void }}
 * props - Section names, the open one, what a search matched, and the selection handler
 * @returns {Markup} The navigation, or a note when nothing matches
 */
export const SettingsNav = ({ names, current, matches, onChange }) => {
  useLayoutEffect(() => revealSection(current), [current]);
  const dirty = useDraftBadges('settings');
  const shown = names.filter(
    name => name === current || !matches || matches.sections.has(name)
  );
  const remaining = new Set(shown);
  const ordered = Object.entries(AREAS).flatMap(([group, keys]) =>
    keys.filter(name => remaining.delete(name)).map(name => ({ group, name }))
  );
  const tabs = ordered
    .concat([...remaining].map(name => ({ group: 'Other', name })))
    .map(({ group, name }) => {
      const count = matches?.sections.get(name)?.count ?? 0;
      const label = humanize(name);
      const suffix = ` ${countWords(count, 'match', 'matches')}`;
      const unsaved = dirty(name);
      const text = count ? `${label}, ${count}${suffix}` : label;
      return {
        group,
        id: `settings-${name}`,
        text: unsaved ? `${text}, unsaved` : text,
        label: html`${label}${
          count
            ? html`<span class="count"
                ><span class="sr-only">, </span>${count}<span class="sr-only"
                  >${suffix}</span
                ></span
              >`
            : null
        }${unsaved && html`<span class="count">Unsaved</span>`}`,
      };
    });
  return html`<${Tabs}
      vertical
      label="Settings sections"
      tabs=${tabs}
      value=${`settings-${current}`}
      onChange=${(/** @type {string} */ id) => onChange(id.slice('settings-'.length))}
    />
    ${matches?.sections.size === 0 ? html`<p class="small muted settings-no-match">Nothing here matches. To list every key, run <code>vespiary config get</code>.</p>` : null} `;
};
