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

/** @import { Changes, Field, Revision, Snapshot, Values } from './draft-store.mjs' */

export const DraftSession = createContext({
  scope: 'local',
  store: fallbackStore,
});

/** @typedef {{patch: Values, values: Values, revision?: Revision}} Submission */
/** @typedef {(submission: Submission) => Promise<Snapshot | void>} Save */
/** @typedef {{key: string, entityId?: string, retainDefault?: string, serverValue: Values, revision?: Revision, fields: Record<string, Field>, only?: string[]}} DraftOptions */
/** @typedef {{server: () => Snapshot, publish: () => void, only?: string[]}} DraftView */

/** @param {string} path - Field or pending input path
 * @param {string} root - Parent field path */
export const withinField = (path, root) =>
  path === root || path.startsWith(`${root}.`);

/** @template T
 * @param {Record<string, T>} entries - Edits or unfinished inputs
 * @param {string[]} [only] - Visible fields */
const selectFields = (entries, only) =>
  only
    ? Object.fromEntries(
        Object.entries(entries).filter(([path]) =>
          only.some(root => withinField(path, root))
        )
      )
    : entries;

/** @param {Changes} changes - Local edits and unfinished inputs
 * @param {string[]} [only] - Visible fields */
const selectChanges = (changes, only) => ({
  fields: selectFields(changes.fields, only),
  pending: selectFields(changes.pending, only),
});

/** @param {Record<string, Field>} fields - Declared editable fields
 * @param {string} path - Field or unfinished input */
const secretField = (fields, path) =>
  Object.entries(fields).some(
    ([root, field]) => field.secret && withinField(path, root)
  );

/** @param {Values} initial - Creation form defaults
 * @param {string[]} [secrets] - Fields permitted to hold credentials */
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
 * @param {DraftOptions} options - Latest server snapshot and form fields */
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
  /** Reads the latest acknowledged server snapshot. */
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

  /** Reads the acknowledged server revision. */
  const latestRevision = () => server().revision;
  /** Reads the latest server values, including acknowledged saves. */
  const latestValues = () => server().value;
  /** @param {string} path - Field to inspect in the current draft */
  const valueOf = path => fieldValue(editor.values(), path);
  /** @param {string} path - Field that may contain credentials */
  const secret = path => secretField(fields, path);
  /** Whether any input is still unsaved, including after a response. */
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

/** @param {import('./draft-store.mjs').Draft} draft - Shared form
 * @param {Record<string, Field>} fields - Editable fields
 * @param {DraftView} view - Current server state and visible fields */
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
  /** @param {string} path - Declared field name */
  const set = path => (/** @type {any} */ value) => edit(path, value);
  /** Builds the form values from the latest server and the local fields. */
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

/** @param {import('./draft-store.mjs').Draft} draft - Shared form
 * @param {Record<string, Field>} fields - Editable fields
 * @param {DraftView} view - Current server state and visible fields */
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
  /** @param {string} root - Removed editor or row */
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

/** @param {import('./draft-store.mjs').Draft} draft - Shared form
 * @param {DraftView} view - Current server state and visible fields */
function draftSaver(draft, { server, publish, only }) {
  const { changes } = draft;
  /** @param {Snapshot} current - Current server value from a conflict */
  const receive = current => {
    draft.settled = { before: server(), after: current };
    publish();
  };
  /** @param {Save} write - Sends the captured values and returns the saved snapshot
   * @param {{ only?: string[], reset?: boolean, unchanged?: boolean, reloadConflict?: boolean }} [options] - Section selection and creation behavior */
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
 * @param {Record<string, import('./draft-store.mjs').Edit>} sent - Submitted edits */
function includeDefaults(values, before, sent) {
  const clean = Object.entries(values).map(([path, value]) => [
    path,
    { value, base: fieldValue(before.value, path) },
  ]);
  return { ...Object.fromEntries(clean), ...sent };
}

/** @param {Record<string, import('./draft-store.mjs').Edit>} fields - Local edits
 * @param {Snapshot} before - Current server state
 * @param {boolean} [unchanged] - Allow submitting with no edits */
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
 * @param {Record<string, import('./draft-store.mjs').Edit>} fields - Local edits */
function applyEdits(base, fields) {
  return Object.entries(fields).reduce(
    (out, [path, item]) => putField(out, path, item.value),
    base
  );
}

/** @param {Values} stored - Latest server values
 * @param {string} path - Field name
 * @param {import('./draft-store.mjs').Edit} edit - Local edit */
function fieldConflict(stored, path, edit) {
  const current = fieldValue(stored, path);
  return !sameValue(edit.base, current) && !sameValue(edit.value, current);
}

/** Settings and other tab bars can mark edited forms while they are unmounted.
 * @param {string} key - Form key */
export function useDraftBadges(key) {
  const { scope, store } = useContext(DraftSession);
  void store.changed.value;
  /** @param {string} entity - Form entity
   * @param {string} [entry] - Prefix of a group of fields */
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
 * @param {(values: Values) => Promise<any>} create - Sends the captured values */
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
