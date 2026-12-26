import { createContext } from 'preact';
import { useContext, useEffect, useMemo } from 'preact/hooks';

import { createDraftStore, fieldValue } from '../lib/draft-store.mjs';
import { html } from '../lib/html.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { DraftSession } from '../lib/use-draft-form.mjs';

/** @import { useDraftForm } from '../lib/use-draft-form.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @typedef {ReturnType<typeof useDraftForm>} DraftForm */

export const DraftFieldScope = createContext(
  /** @type {{form: DraftForm, path: string, secret?: boolean} | null} */ (null)
);

/**
 * Warns before navigation when the store still has unsaved edits.
 * @param {ReturnType<typeof createDraftStore>} store - The signed-in draft store
 */
const useBeforeUnload = store => {
  useEffect(() => {
    /** @param {BeforeUnloadEvent} event - A browser navigation or reload */
    const beforeUnload = event => {
      if (store.dirty.peek()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [store]);
};

/**
 * @param {{scope: string, children: Markup}} props - Signed-in identity and its dashboard
 * @returns {Markup} Markup for the draft provider.
 */
export function DraftProvider({ scope, children }) {
  const store = useMemo(() => createDraftStore(scope), [scope]);
  useBeforeUnload(store);

  return html`<${DraftSession.Provider} value=${{ scope, store }}
    >${children}<//
  >`;
}

/** @param {string} title - Title for the current route */
const useDraftTitle = title => {
  const { store } = useContext(DraftSession);
  const suffix = store.dirty.value ? ' • Unsaved changes' : '';
  useEffect(() => {
    document.title = title + suffix;
  }, [title, suffix]);
};

/**
 * @param {{title: string}} props - Title for the current route
 * @returns {null} No rendered content.
 */
export function DraftTitle({ title }) {
  useDraftTitle(title);
  return null;
}

/**
 * @param {{form: DraftForm, path: string, label?: string, secret?: boolean}} props - Conflicted field
 * @returns {Markup} Markup for the stack, or no content when hidden.
 */
export function DraftConflict({ form, path, label, secret }) {
  if (!form.conflicts.includes(path)) {
    return null;
  }

  return html`<div class="stack small">
    <span class="muted" role="status"
      >${label ? `${label} changed elsewhere.` : 'Changed elsewhere.'}
      ${secret ? '' : html` Current value <code>${JSON.stringify(fieldValue(form.serverValue, path)) ?? '(empty)'}</code>`}
    </span>
    <div class="actions control-row">
      <button type="button" onClick=${() => form.keepMine(path)}>
        Keep mine
      </button>
      <button type="button" onClick=${() => form.useTheirs(path)}>
        Use theirs
      </button>
    </div>
  </div>`;
}

/**
 * @param {{form: DraftForm, conflicts?: boolean}} props - Form-level save feedback
 * @returns {Markup} Markup for the draft conflict, or no content when hidden.
 */
export function DraftStatus({ form, conflicts = true }) {
  const unfinished = Object.keys(form.pending);
  // Dialogs skip their discard prompt for drafts kept across closing.
  return html`<span hidden data-draft-retained></span>
    ${
      form.warn && unfinished.length > 0
        ? html`<div class="stack">
            <p class="hint" role="alert">
              You have an unfinished entry. Add or clear it before saving.
            </p>
            <div class="actions control-row">
              ${unfinished.map(
                path =>
                  html`<button
                    type="button"
                    onClick=${() => form.setPending(path, '')}
                  >
                    Clear unfinished entry (${path})
                  </button>`
              )}
            </div>
          </div>`
        : null
    }
    ${
      conflicts &&
      form.conflicts.map(
        path =>
          html`<${DraftConflict}
            key=${path}
            form=${form}
            path=${path}
            secret=${form.secret(path)}
            label=${path
              .split('.')
              .map(part => humanize(part))
              .join(' · ')}
          />`
      )
    } `;
}
