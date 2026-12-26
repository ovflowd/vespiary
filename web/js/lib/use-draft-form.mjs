import { createContext } from 'preact';
import { useContext, useEffect, useMemo } from 'preact/hooks';

import {
  createDraftStore,
  currentSnapshot,
  draftAt,
  fallbackStore,
  fieldValue,
  isDirty,
  publishDraft,
  putField,
  sameValue,
  settleDraft,
  updateDraftCount,
} from './draft-store.mjs';

/**
 * @import {
 *   Changes,
 *   Draft,
 *   Edit,
 *   Field,
 *   Revision,
 *   Snapshot,
 *   Values,
 * } from './draft-store.mjs'
 */

export const DraftSession = createContext({
  scope: 'local',
  store: fallbackStore,
});

/** @typedef {{patch: Values, values: Values, revision?: Revision}} Submission */
/** @typedef {(submission: Submission) => Promise<Snapshot | void>} Save */
/** @typedef {{key: string, entityId?: string, retainDefault?: string, serverValue: Values, revision?: Revision, fields: Record<string, Field>, only?: string[]}} DraftOptions */
/** @typedef {{server: () => Snapshot, publish: () => void, only?: string[]}} DraftView */

/** @param {string} path - Field or pending input path
 * @param {string} root - Parent field path
 * @returns {boolean} Whether the path is the field itself or one of its descendants.
 */
export const withinField = (path, root) =>
  path === root || path.startsWith(`${root}.`);

/** @template T
 * @param {Record<string, T>} entries - Edits or unfinished inputs
 * @param {string[]} [only] - Visible fields
 * @returns {Record<string, T>} The entries belonging to the requested field roots.
 */
const selectFields = (entries, only) =>
  only
    ? Object.fromEntries(
        Object.entries(entries).filter(([path]) =>
          only.some(root => withinField(path, root))
        )
      )
    : entries;

/** @param {Changes} changes - Local edits and unfinished inputs
 * @param {string[]} [only] - Visible fields
 * @returns {{ fields: Record<string, Edit>; pending: Record<string, { text: string; secret?: boolean }> }} The captured edits and pending input for the requested fields.
 */
const selectChanges = (changes, only) => ({
  fields: selectFields(changes.fields, only),
  pending: selectFields(changes.pending, only),
});

/** @param {Record<string, Field>} fields - Declared editable fields
 * @param {string} path - Field or unfinished input
 * @returns {boolean} Whether the path belongs to a field marked as secret.
 */
const secretField = (fields, path) =>
  Object.entries(fields).some(
    ([root, field]) => field.secret && withinField(path, root)
  );

/** @param {Values} initial - Creation form defaults
 * @param {string[]} [secrets] - Fields permitted to hold credentials
 * @returns {{ [k: string]: { secret: boolean } }} Field metadata keyed by the initial setting names, including which values are secret.
 */
export const draftFields = (initial, secrets = []) =>
  Object.fromEntries(
    Object.keys(initial).map(key => [
      key,
      { secret: key === 'setupCommand' || secrets.includes(key) },
    ])
  );

/**
 * Tracks editable leaves over the current server state and acknowledges only
 * the edits included in each request.
 * @param {DraftOptions} options - Form identity, current server state and editable fields
 * @returns {{ values: Values; latest: () => Values; latestRevision: () => Revision; valueOf: (path: string) => any; secret: (path: string) => boolean; pending: Record<string, { text: string; secret?: boolean }>; listKeys: Map<string, string[]>; warn: boolean; isDirty: () => boolean; dirty: boolean; busy: boolean; conflicts: string[]; serverValue: Values; save: (write: Save, options?: { only?: string[]; reset?: boolean; unchanged?: boolean; reloadConflict?: boolean }) => Promise<boolean>; receive: (current: Snapshot) => void; setPending: (path: string, text: string, secret?: boolean) => void; clearPending: (root: string) => void; useTheirs: (path: string) => void; keepMine: (path: string) => void; discard: () => void; set: (path: string) => (value: any) => void; replace: (next: Values) => void }} The current form values, edit controls, conflict state, and save handlers.
 */
export const useDraftForm = options => {
  const context = useContext(DraftSession);
  const session = useMemo(
    () =>
      context.store === fallbackStore
        ? { scope: context.scope, store: createDraftStore(undefined, false) }
        : context,
    [context]
  );
  useEffect(
    () => updateDraftCount(session.store),
    [session.store, options.key, options.entityId]
  );
  return bindDraftForm(session, options);
};

/** @param {{scope:string, store:typeof fallbackStore}} session - Isolated draft registry
 * @param {DraftOptions} options - Latest server snapshot and form fields
 * @returns {{ values: Values; latest: () => Values; latestRevision: () => Revision; valueOf: (path: string) => any; secret: (path: string) => boolean; pending: Record<string, { text: string; secret?: boolean }>; listKeys: Map<string, string[]>; warn: boolean; isDirty: () => boolean; dirty: boolean; busy: boolean; conflicts: string[]; serverValue: Values; save: (write: Save, options?: { only?: string[]; reset?: boolean; unchanged?: boolean; reloadConflict?: boolean }) => Promise<boolean>; receive: (current: Snapshot) => void; setPending: (path: string, text: string, secret?: boolean) => void; clearPending: (root: string) => void; useTheirs: (path: string) => void; keepMine: (path: string) => void; discard: () => void; set: (path: string) => (value: any) => void; replace: (next: Values) => void }} The editor state and save controls for the selected draft.
 */
export function bindDraftForm(
  { scope, store },
  { key, entityId, serverValue, revision, fields, only, retainDefault }
) {
  const id = JSON.stringify([scope, key, entityId ?? '']);
  const draft = draftAt(store, id);
  void draft.serial.value;
  const { changes } = draft;
  // An older dirty draft without a recorded destination needs a new choice.
  const value =
    retainDefault && isDirty(changes)
      ? {
          ...serverValue,
          [retainDefault]:
            changes.defaults?.[retainDefault] ??
            changes.fields[retainDefault]?.base ??
            '',
        }
      : serverValue;
  const incoming = { value, revision };
  /**
   * Reads the latest acknowledged server snapshot.
   * @returns {Snapshot} Reads the latest acknowledged server snapshot.
   */
  const server = () => currentSnapshot(draft, incoming);
  /** Persists edits immediately, including when leaving via a link. */
  const publish = () => {
    if (retainDefault && !fields[retainDefault].secret) {
      changes.defaults = isDirty(changes)
        ? { [retainDefault]: incoming.value[retainDefault] }
        : undefined;
    }
    publishDraft(store, id, draft);
  };
  const view = { server, publish, only };
  const editor = draftEditor(draft, selectFields(fields, only), view);
  const saving = draftSaver(draft, view);
  const latest = server().value;
  const visible = selectChanges(changes, only);
  const conflicts = Object.entries(visible.fields)
    .filter(([path, item]) => fieldConflict(latest, path, item))
    .map(([path]) => path);

  /**
   * Reads the acknowledged server revision.
   * @returns {Revision} Reads the acknowledged server revision.
   */
  const latestRevision = () => server().revision;
  /**
   * Reads the latest server values, including acknowledged saves.
   * @returns {Values} Reads the latest server values, including acknowledged saves.
   */
  const latestValues = () => server().value;
  /**
   * @param {string} path - Field to inspect in the current draft
   * @returns {ReturnType<typeof fieldValue>} The current value at the requested draft field path.
   */
  const valueOf = path => fieldValue(editor.values(), path);
  /**
   * @param {string} path - Field that may contain credentials
   * @returns {boolean} Whether the field is configured to hold credentials.
   */
  const secret = path => secretField(fields, path);
  /**
   * Whether any input is still unsaved, including after a response.
   * @returns {boolean} Whether any input is still unsaved, including after a response.
   */
  const dirty = () => isDirty(selectChanges(changes, only));
  return {
    ...editor,
    ...saving,
    values: editor.values(),
    latest: latestValues,
    latestRevision,
    valueOf,
    secret,
    pending: visible.pending,
    listKeys: draft.listKeys,
    warn: draft.warn,
    isDirty: dirty,
    dirty: dirty(),
    busy: Boolean(draft.saving),
    conflicts,
    serverValue: latest,
  };
}

/** @param {Draft} draft - Shared form
 * @param {Record<string, Field>} fields - Editable fields
 * @param {DraftView} view - Current server state and visible fields
 * @returns {{ setPending: (path: string, text: string, secret?: boolean) => void; clearPending: (root: string) => void; useTheirs: (path: string) => void; keepMine: (path: string) => void; discard: () => void; set: (path: string) => (value: any) => void; replace: (next: Values) => void; values: () => Values }} Callbacks for editing, replacing, and reading draft values.
 */
function draftEditor(draft, fields, view) {
  const { server, publish, only } = view;
  const { changes } = draft;
  /** @param {string} path - Declared field name
   * @param {any} value - Edited field value */
  const edit = (path, value) => {
    if (!Object.hasOwn(fields, path)) {
      return;
    }
    const current = fieldValue(server().value, path);
    if (sameValue(value, current) && !draft.saving?.[path]) {
      delete changes.fields[path];
    } else {
      const previous = changes.fields[path];
      changes.fields[path] = {
        value,
        base: previous ? previous.base : current,
        secret: fields[path].secret,
      };
    }
    publish();
  };
  /**
   * @param {string} path - Declared field name
   * @returns {(value: any) => void} A setter bound to the requested field path.
   */
  const set = path => (/** @type {any} */ value) => edit(path, value);
  /**
   * Builds the form values from the latest server and the local fields.
   * @returns {Values} Builds the form values from the latest server and the local fields.
   */
  const values = () =>
    applyEdits(server().value, selectFields(changes.fields, only));
  /** @param {Values} next - Updated values from a grouped editor */
  const replace = next => {
    const previous = values();
    for (const path of Object.keys(fields)) {
      if (!sameValue(fieldValue(next, path), fieldValue(previous, path))) {
        edit(path, fieldValue(next, path));
      }
    }
  };
  const controls = draftControls(draft, fields, view);
  return { set, replace, values, ...controls };
}

/** @param {Draft} draft - Shared form
 * @param {Record<string, Field>} fields - Editable fields
 * @param {DraftView} view - Current server state and visible fields
 * @returns {{ setPending: (path: string, text: string, secret?: boolean) => void; clearPending: (root: string) => void; useTheirs: (path: string) => void; keepMine: (path: string) => void; discard: () => void }} Controls for retaining incomplete input, resolving conflicts, and discarding edits.
 */
function draftControls(draft, fields, { server, publish, only }) {
  const { changes } = draft;
  /** @param {string} path - Stable identifier for an entry control
   * @param {string} text - Raw unfinished input
   * @param {boolean} [secret] - Whether it may contain private credentials */
  const setPending = (path, text, secret) => {
    if (text) {
      changes.pending[path] = {
        text,
        secret: secret || secretField(fields, path),
      };
    } else {
      delete changes.pending[path];
    }
    publishPending();
  };
  /** Publishes unfinished inputs and clears their warning when resolved. */
  const publishPending = () => {
    if (!Object.keys(changes.pending).length) {
      draft.warn = false;
    }
    publish();
  };
  /** @param {string[]} [roots] - Removed editors or rows */
  const dropPending = roots => {
    for (const path of Object.keys(selectFields(changes.pending, roots))) {
      delete changes.pending[path];
    }
    for (const path of draft.listKeys.keys()) {
      if (!roots || roots.some(root => withinField(path, root))) {
        draft.listKeys.delete(path);
      }
    }
    publishPending();
  };
  /**
   * @param {string} root - Removed editor or row
   * @returns {void} No return value.
   */
  const clearPending = root => dropPending([root]);
  /** @param {string} path - Field to restore */
  const useTheirs = path => {
    delete changes.fields[path];
    clearPending(path);
  };
  /** @param {string} path - Field to keep */
  const keepMine = path => {
    const item = changes.fields[path];
    item.base = fieldValue(server().value, path);
    if (sameValue(item.base, item.value)) {
      delete changes.fields[path];
    }
    publish();
  };
  /** Drops all edits and unfinished inputs for this form. */
  const discard = () => {
    for (const path of Object.keys(selectFields(changes.fields, only))) {
      delete changes.fields[path];
    }
    dropPending(only);
  };

  return { setPending, clearPending, useTheirs, keepMine, discard };
}

/** @param {Draft} draft - Shared form
 * @param {DraftView} view - Current server state and visible fields
 * @returns {{ save: (write: Save, options?: { only?: string[]; reset?: boolean; unchanged?: boolean; reloadConflict?: boolean }) => Promise<boolean>; receive: (current: Snapshot) => void }} Handlers for submitting captured edits and receiving a fresh server snapshot.
 */
function draftSaver(draft, { server, publish, only }) {
  const { changes } = draft;
  /** @param {Snapshot} current - Current server value from a conflict */
  const receive = current => {
    draft.settled = { before: server(), after: current };
    publish();
  };
  /** @param {Save} write - Sends the captured values and returns the saved snapshot
   * @param {{ only?: string[], reset?: boolean, unchanged?: boolean, reloadConflict?: boolean }} [options] - Section selection and creation behavior
   * @returns {Promise<boolean>} Whether the selected edits were accepted and acknowledged.
   */
  const save = async (write, options = {}) => {
    if (draft.saving) {
      return false;
    }
    const { fields, pending } = selectChanges(
      selectChanges(changes, only),
      options.only
    );
    if (Object.keys(pending).length) {
      draft.warn = true;
      publish();
      return false;
    }

    const before = server();
    const sent = submissionFields(fields, before, options.unchanged);
    if (!sent) {
      return false;
    }

    const current = applyEdits(before.value, sent);
    const patch = applyEdits({}, sent);
    draft.saving = sent;
    publish();
    try {
      const result = await write({
        patch,
        values: current,
        revision: before.revision,
      });
      const value = options.reset ? before.value : current;
      const acknowledged = options.reset
        ? includeDefaults(current, before, sent)
        : sent;
      settleDraft(
        draft,
        before,
        result ?? { value, revision: before.revision },
        acknowledged
      );
      return true;
    } catch (error) {
      const changed = /** @type {{details?: { current?: Snapshot }}} */ (error)
        ?.details?.current;
      if (changed?.value && !options.reloadConflict) {
        receive(changed);
      }
      throw error;
    } finally {
      draft.saving = null;
      publish();
    }
  };

  return { save, receive };
}

/** @param {Values} values - Captured full form
 * @param {Snapshot} before - Original server values
 * @param {Record<string, Edit>} sent - Submitted edits
 * @returns {Record<string, Edit>} Submitted edits plus captured defaults, with their original server values.
 */
function includeDefaults(values, before, sent) {
  const clean = Object.entries(values).map(([path, value]) => [
    path,
    { value, base: fieldValue(before.value, path) },
  ]);
  return { ...Object.fromEntries(clean), ...sent };
}

/** @param {Record<string, Edit>} fields - Local edits
 * @param {Snapshot} before - Current server state
 * @param {boolean} [unchanged] - Allow submitting with no edits
 * @returns {{ [k: string]: Edit } | null} The submitted edits, or null when no submission is needed.
 */
function submissionFields(fields, before, unchanged) {
  const selected = Object.entries(fields);
  if (
    selected.some(([path, item]) => fieldConflict(before.value, path, item)) ||
    (!unchanged && !selected.length)
  ) {
    return null;
  }
  return Object.fromEntries(selected);
}

/** @param {Values} base - Server values or empty patch
 * @param {Record<string, Edit>} fields - Local edits
 * @returns {Values} The server values with the captured draft edits applied.
 */
function applyEdits(base, fields) {
  return Object.entries(fields).reduce(
    (out, [path, item]) => putField(out, path, item.value),
    base
  );
}

/** @param {Values} stored - Latest server values
 * @param {string} path - Field name
 * @param {Edit} edit - Local edit
 * @returns {boolean} Whether the server changed a field to a value different from both the base and the local edit.
 */
function fieldConflict(stored, path, edit) {
  const current = fieldValue(stored, path);
  return !sameValue(edit.base, current) && !sameValue(edit.value, current);
}

/** Settings and other tab bars can mark edited forms while they are unmounted.
 * @param {string} key - Form key
 * @returns {(entity: string, entry?: string) => boolean} A predicate that marks tabs with any retained edits or incomplete text.
 */
export function useDraftBadges(key) {
  const { scope, store } = useContext(DraftSession);
  void store.changed.value;
  /** @param {string} entity - Form entity
   * @param {string} [entry] - Prefix of a group of fields
   * @returns {boolean} Whether any retained change belongs to the requested tab entry.
   */
  return (entity, entry) => {
    const found = store.drafts.get(JSON.stringify([scope, key, entity]));
    if (!found) {
      return false;
    }
    const { fields, pending } = found.changes;
    return Object.keys(fields)
      .concat(Object.keys(pending))
      .some(path => !entry || path.startsWith(`${entry}.`));
  };
}

/** Sends one creation request and clears only the captured edits.
 * @param {ReturnType<typeof useDraftForm>} form - Creation form
 * @template T
 * @param {(values: Values) => Promise<T>} create - Sends the captured values
 * @returns {Promise<T | null>} The created record, or null when saving the draft did not complete.
 */
export async function createWithDraft(form, create) {
  /** @type {any} */
  let result;
  const saved = await form.save(
    async ({ values }) => {
      result = await create(values);
    },
    { reset: true, unchanged: true }
  );
  return saved ? result : null;
}
