import { useEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { matchSummary } from '../lib/settings-search.mjs';
import { useDraftBadges } from '../lib/use-draft-form.mjs';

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

/**
 * The settings sections, only those a search matched while there is one,
 * each with how many of its settings match.
 *
 * @param
 * {{ names: string[], current: string, matches: SettingsMatches | null, link: (section: string) => string }}
 * props - Section names, the open one, what a search matched, and the link
 * of a section
 * @returns {Markup} The navigation, or a note when nothing matches
 */
export const SettingsNav = ({ names, current, matches, link }) => {
  const dirty = useDraftBadges('settings');
  if (matches?.sections.size === 0) {
    return html`<p class="small muted settings-no-match">
      Nothing here matches. To list every key, run
      <code>vespiary config get</code>.
    </p>`;
  }

  const shown = matches
    ? names.filter(name => matches.sections.has(name))
    : names;

  return html`<nav aria-label="Settings sections">
    <ul class="nav">
      ${shown.map(name => {
        const count = matches?.sections.get(name)?.count ?? 0;

        return html`<li>
          <a
            href=${link(name)}
            aria-current=${name === current ? 'page' : undefined}
            >${humanize(name)}${
              count
                ? html`<span class="count"
                    ><span class="sr-only">, </span>${count}<span
                      class="sr-only"
                      >${count === 1 ? ' match' : ' matches'}</span
                    ></span
                  >`
                : null
            }${dirty(name) && html`<span class="count">Unsaved</span>`}</a
          >
        </li>`;
      })}
    </ul>
  </nav>`;
};
