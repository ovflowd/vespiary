import { signal } from '@preact/signals';

/** @import { Signal } from '@preact/signals' */

/** @typedef {Record<string, any>} Values */
/** @typedef {string | number | undefined} Revision */
/** @typedef {{ secret?: boolean }} Field */
/** @typedef {{ value: any, base: any, secret?: boolean }} Edit */
/** @typedef {{ defaults?: Values, fields: Record<string, Edit>, pending: Record<string, {text: string, secret?: boolean}> }} Changes */
/** @typedef {{value: Values, revision?: Revision}} Snapshot */
/** @typedef {{ changes: Changes, serial: Signal<number>, saving: Record<string, Edit> | null, warn: boolean, listKeys: Map<string, string[]>, settled?: { before: Snapshot, after: Snapshot } }} Draft */

const PREFIX = 'vespiary.draft.v1:';

/** Drop persisted reply drafts for an intentional sign-out.
 * @param {string} scope - Signed-in identity */
export function clearReplyDrafts(scope) {
  const prefix = `${PREFIX}${JSON.stringify([scope, 'request-reply']).slice(0, -1)},`;
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix)) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Storage may be disabled.
  }
}

/** @param {string} [scope] - Account whose reloadable drafts to restore
 * @param {boolean} [persist] - Save non-secret fields for reload
 * @returns {{ persist: boolean; drafts: Map<string, Draft>; dirty: Signal<number>; changed: Signal<number> }} The draft cache and its persistence controls.
 */
export const createDraftStore = (scope, persist = true) => {
  const store = {
    persist,
    drafts: new Map(/** @type {[string, Draft][]} */ ([])),
    dirty: signal(0),
    changed: signal(0),
  };
  if (scope) {
    try {
      const prefix = `${PREFIX}${JSON.stringify([scope]).slice(0, -1)},`;
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key?.startsWith(prefix)) {
          draftAt(store, key.slice(PREFIX.length));
        }
      }
    } catch {
      // Drafts can still be kept in memory.
    }
    updateDraftCount(store);
  }
  return store;
};

/**
 * @param {Changes} changes - Edits and unfinished inputs
 * @returns {boolean} Whether there are retained field edits or unfinished inputs.
 */
export const isDirty = changes =>
  Object.keys(changes.fields).length > 0 ||
  Object.keys(changes.pending).length > 0;

/**
 * @param {string} id - Account-scoped storage key
 * @returns {Changes} The restored draft changes, or empty edits if recovery fails.
 */
const restore = id => {
  try {
    const saved = sessionStorage.getItem(PREFIX + id);
    if (saved) {
      return /** @type {Changes} */ (JSON.parse(saved));
    }
  } catch {
    // Storage can be disabled or cleared independently of this page.
  }

  return { fields: {}, pending: {} };
};

/** @param {ReturnType<typeof createDraftStore>} store - Registry
 * @param {string} id - Scoped form identity
 * @returns {Draft} A retained draft for this key, or a fresh draft initialized for editing.
 */
export const draftAt = (store, id) => {
  const found = store.drafts.get(id);
  if (found) {
    return found;
  }

  const draft = {
    changes: store.persist ? restore(id) : { fields: {}, pending: {} },
    serial: signal(0),
    saving: null,
    warn: false,
    listKeys: new Map(),
  };
  store.drafts.set(id, draft);
  return /** @type {Draft} */ (draft);
};

/** @param {ReturnType<typeof createDraftStore>} store - Registry
 * @param {string} id - Scoped form identity
 * @param {Draft} draft - Changed form */
export const publishDraft = (store, id, draft) => {
  const { fields, pending } = draft.changes;
  const storable = {
    defaults: draft.changes.defaults,
    fields: Object.fromEntries(
      Object.entries(fields).filter(([, item]) => !item.secret)
    ),
    pending: Object.fromEntries(
      Object.entries(pending).filter(([, item]) => !item.secret)
    ),
  };
  if (store.persist) {
    try {
      if (isDirty(storable)) {
        sessionStorage.setItem(PREFIX + id, JSON.stringify(storable));
      } else {
        sessionStorage.removeItem(PREFIX + id);
      }
    } catch {
      // In-memory drafts still work if storage is unavailable or full.
    }
  }

  draft.serial.value += 1;
  updateDraftCount(store);
  store.changed.value += 1;
};

/** @param {ReturnType<typeof createDraftStore>} store - Registry */
export const updateDraftCount = store => {
  store.dirty.value = [...store.drafts.values()].filter(draft =>
    isDirty(draft.changes)
  ).length;
};

/** @param {unknown} a - First JSON value
 * @param {unknown} b - Second JSON value
 * @returns {boolean} Whether both JSON values match */
export const sameValue = (a, b) => {
  if (Object.is(a, b)) {
    return true;
  }
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }

  const left = /** @type {Values} */ (a);
  const right = /** @type {Values} */ (b);
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      key => Object.hasOwn(right, key) && sameValue(left[key], right[key])
    )
  );
};

/** @param {Values} object - Form values
 * @param {string} path - Dot-separated field name
 * @returns {any} Value at the path */
export const fieldValue = (object, path) =>
  path.split('.').reduce((value, part) => value?.[part], object);

/** @param {Values} object - Form values or patch
 * @param {string} path - Dot-separated field name
 * @param {any} value - Replacement field
 * @returns {Values} Values with this field set */
export const putField = (object, path, value) => {
  const [head, ...tail] = path.split('.');
  return {
    ...object,
    [head]: tail.length
      ? putField(object[head] ?? {}, tail.join('.'), value)
      : value,
  };
};

/** @param {Draft} draft - Form state
 * @param {Snapshot} incoming - Latest render's server state
 * @returns {Snapshot} The latest server snapshot acknowledged by the form.
 */
export const currentSnapshot = (draft, incoming) => {
  const saved = draft.settled;
  if (!saved) {
    return incoming;
  }
  if (
    typeof incoming.revision === 'number' &&
    typeof saved.after.revision === 'number' &&
    incoming.revision < saved.after.revision
  ) {
    return saved.after;
  }

  const stillBefore =
    incoming.revision === saved.before.revision &&
    sameValue(incoming.value, saved.before.value);
  if (stillBefore) {
    return saved.after;
  }
  draft.settled = undefined;
  return incoming;
};

/** @param {Draft} draft - Form state
 * @param {Snapshot} before - Server state when the request started
 * @param {Snapshot} after - Server state after saving
 * @param {Record<string, Edit>} sent - Exact field edits submitted */
export const settleDraft = (draft, before, after, sent) => {
  draft.settled = { before, after };
  for (const [path, saved] of Object.entries(sent)) {
    const edit = draft.changes.fields[path];
    if (!edit) {
      continue;
    }

    const base = fieldValue(after.value, path);
    if (sameValue(edit.value, saved.value) || sameValue(edit.value, base)) {
      delete draft.changes.fields[path];
    } else {
      draft.changes.fields[path] = { ...edit, base };
    }
  }
};

export const fallbackStore = createDraftStore();
