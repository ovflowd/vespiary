import { useLayoutEffect, useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { useDraftForm } from '../../lib/use-draft-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {unknown} value - Catalog action or declaration field
 * @returns {string | undefined} The JSON value formatted with two-space
 * indentation
 */
const format = value => JSON.stringify(value, null, 2);

/** Keep incomplete JSON editable while other controls save.
 * @param {string} text - Owner's draft
 * @returns {unknown} The parsed JSON value, or undefined for malformed input
 */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** @typedef {{name:string, description:string, policy?:string}} Tool */
/** @typedef {{action: string; server: {transport?:string,args?:string[],env?:Record<string,string>,policy?: string; tools: Tool[]}}} DraftAction */

/** Separate policy edits from edits to the tool declaration.
 * @param {Tool[]} tools - Valid named tools
 * @returns {{ policy: undefined; name: string; description: string }[]} Tool
 * declarations with local approval policies cleared
 */
const declarations = tools =>
  tools.map(tool => ({ ...tool, policy: undefined }));

/** Apply policy-only edits to the other list by tool name.
 * @param {Tool[]} base - Original tools
 * @param {Tool[]} edited - Policy changes
 * @param {Tool[]} current - Other tool changes
 * @returns {Tool[] | undefined} The edited tools with current policies
 * reapplied, or undefined on conflict
 */
function replayPolicies(base, edited, current) {
  if (
    ![edited, current].every(
      list =>
        Array.isArray(list) &&
        list.every(tool => typeof tool?.name === 'string')
    ) ||
    format(declarations(base)) !== format(declarations(edited))
  ) {
    return;
  }
  const updated = new Map(current.map(tool => [tool.name, tool]));
  if (updated.size !== current.length) {
    return;
  }
  for (const [i, tool] of base.entries()) {
    const policy = edited[i].policy;
    if (policy === tool.policy) {
      continue;
    }
    const saved = updated.get(tool.name);
    if (!saved || (saved.policy !== tool.policy && saved.policy !== policy)) {
      return;
    }
    updated.set(tool.name, { ...saved, policy });
  }
  return [...updated.values()];
}

/**
 * @param {any} projects - Scope overrides from the JSON editor
 * @returns {boolean | null | undefined | 0 | ''} Whether the project values
 * have the expected shape
 */
const validProjects = projects =>
  projects &&
  typeof projects === 'object' &&
  !Array.isArray(projects) &&
  Object.values(projects).every(value => typeof value === 'boolean');

/** @param {any} fields - JSON object
 * @param {string} key - Field or project ID
 * @returns {unknown} The field's own value, or undefined if absent
 */
const field = (fields, key) =>
  Object.hasOwn(fields, key) ? fields[key] : undefined;

/** Carry independent fields forward across saves.
 * @param {any} base - Fields the owner started editing
 * @param {any} draft - Edited fields
 * @param {any} latest - Saved fields
 * @param {boolean} [server] - Whether to reconcile the tool policy list
 * @returns {Record<string, unknown> | undefined} Merged field values, or
 * undefined for overlapping edits
 */
function mergeFields(base, draft, latest, server) {
  const merged = Object.assign(Object.create(null), draft);
  const fields = new Set([...Object.keys(base), ...Object.keys(latest)]);
  for (const key of fields) {
    const before = format(field(base, key));
    const after = format(field(latest, key));
    if (before === after) {
      continue;
    }
    const edit = format(field(draft, key));
    if (edit !== before && edit !== after) {
      let value;
      if (server && key === 'tools') {
        value =
          replayPolicies(base.tools, draft.tools, latest.tools) ??
          replayPolicies(base.tools, latest.tools, draft.tools);
      } else if (
        server &&
        key === 'projects' &&
        validProjects(draft.projects)
      ) {
        value = mergeFields(base.projects, draft.projects, latest.projects);
      }
      if (!value) {
        return;
      }
      merged[key] = value;
    } else if (Object.hasOwn(latest, key)) {
      merged[key] = latest[key];
    } else {
      delete merged[key];
    }
  }
  return merged;
}

/** Keep the edited scope fields if the draft still refers to the same pin.
 * @param {any} base - Reviewed installation
 * @param {any} draft - Edited installation
 * @returns {{global?: boolean; projects?: Record<string, boolean>} | undefined}
 * The changed global and project scope settings, if present
 */
function editedScope(base, draft) {
  const { global, projects, ...pin } = draft;
  const { global: wasGlobal, projects: wereProjects, ...reviewed } = base;
  if (
    Object.keys(pin).length !== Object.keys(reviewed).length ||
    Object.keys(reviewed).some(key => pin[key] !== reviewed[key]) ||
    (global !== undefined && typeof global !== 'boolean') ||
    (projects !== undefined && !validProjects(projects))
  ) {
    return;
  }
  return {
    ...(global !== undefined && global !== wasGlobal && { global }),
    ...(format(projects) !== format(wereProjects) && projects && { projects }),
  };
}

/** Lift the scope patch from an install draft onto the same installed pin.
 * @param {any} base - Reviewed installation
 * @param {any} draft - Edited installation
 * @param {any} latest - Action for the installed pin
 * @returns {Record<string, unknown> | undefined} The current installation with
 * draft scope and policies reapplied, if compatible
 */
function reconcileInstall(base, draft, latest) {
  const scope = editedScope(base, draft);
  if (!scope) {
    return;
  }
  if (
    latest.action === 'scope' &&
    latest.hub === base.hub &&
    latest.name === base.name &&
    latest.checksum === base.checksum
  ) {
    return { ...latest, ...scope };
  }
  if (latest.action === 'save' && latest.server?.name === base.name) {
    const server = latest.server;
    return {
      ...latest,
      server: {
        ...server,
        ...scope,
        projects: { ...server.projects, ...scope.projects },
      },
    };
  }
}

/** Keep compatible edits when another control on the page saves.
 * @param {any} base - Original action
 * @param {any} draft - Edited action
 * @param {any} latest - Current action
 * @returns {Record<string, unknown> | undefined} A rebased catalog action, or
 * undefined if its changes conflict
 */
function reconcile(base, draft, latest) {
  if (format(base) === format(draft)) {
    return latest;
  }
  if (draft?.action !== base.action) {
    return;
  }
  if (base.action === 'install') {
    return reconcileInstall(base, draft, latest);
  }
  if (base.action === 'hub' && draft.hub?.name === base.hub.name) {
    const hub = mergeFields(base.hub, draft.hub, latest.hub);
    return hub && { ...draft, hub };
  }
  if (
    base.server &&
    latest.server &&
    draft.server?.name === base.server.name &&
    draft.reviewedRevision === base.reviewedRevision
  ) {
    const server = mergeFields(base.server, draft.server, latest.server, true);
    return (
      server && { ...draft, reviewedRevision: latest.reviewedRevision, server }
    );
  }
}

/** Keep each editor's original revision until its edits are reconciled.
 * @param {any} initial - Latest persisted action
 * @param {string} [entityId] - Marketplace version being edited
 * @returns {{
 * text: string | undefined;
 * action: DraftAction;
 * edit: (next: unknown, raw?: string) => void;
 * editText: (value: string) => void;
 * buffers: Record<string,string>;
 * pending: (path:string)=>{text:string,set:(next:string)=>void};
 * conflict: Markup
 * }} The editor text, parsed action, change handlers, and conflict status
 */
export function useCatalogDraft(initial, entityId) {
  const [local, setLocal] = useState({
    base: initial,
    action: initial,
    text: /** @type {string|undefined} */ (undefined),
  });
  const draft = useDraftForm({
    key: 'catalog-declaration',
    entityId,
    serverValue: { state: undefined },
    fields: { state: { secret: true } },
  });
  const retained = Boolean(entityId);
  const { buffers, pending, setBuffers } = useBuffers(draft, retained);
  const state = retained ? (draft.values.state ?? local) : local;
  /** Retain only edits, so the form is not reported as unsaved without any.
   * @param {typeof local} next - Editor contents and their saved action */
  const set = next => {
    setLocal(next);
    if (retained) {
      const edited = format(next.action) !== format(next.base);
      draft.set('state')(edited ? next : undefined);
    }
  };
  const { base, action, text } = state;
  const changed = format(base) !== format(initial);
  const merged = changed && reconcile(base, action, initial);
  useLayoutEffect(() => {
    if (merged) {
      set({ base: initial, action: merged, text: undefined });
    }
  }, [merged]);

  /** @param {any} next - Updated action
   * @param {string} [raw] - Preserve formatting and incomplete JSON
   * @returns {void} No value
   */
  const edit = (next, raw) => set({ base, action: next, text: raw });
  /**
   * @param {string} value - Owner's JSON input
   * @returns {void} No value
   */
  const editText = value => edit(parse(value), value);
  const conflict =
    changed &&
    !merged &&
    html`<p role="alert">
      The saved declaration changed. Finish any incomplete JSON and resolve
      conflicting fields using the saved values above, or discard your draft.
      <button
        onClick=${() => {
          if (retained) {
            draft.discard();
          }
          setBuffers({});
          set({ base: initial, action: initial, text: undefined });
        }}
      >
        Discard draft and load current settings
      </button>
    </p>`;
  return {
    text: text ?? format(action),
    action,
    edit,
    editText,
    conflict,
    buffers,
    pending,
  };
}

/** @param {ReturnType<typeof useDraftForm>} draft - Private declaration draft
 * @param {boolean} retained - Whether edits survive closing the editor
 * @returns {{buffers:Record<string,string>,pending:(path:string)=>{text:string,set:(next:string)=>void},setBuffers:(next:Record<string,string>)=>void}} Unfinished launch fields
 */
function useBuffers(draft, retained) {
  const [localBuffers, setBuffers] = useState(
    /** @type {Record<string,string>} */ ({})
  );
  const buffers = retained
    ? Object.fromEntries(
        Object.entries(draft.pending).map(([key, item]) => [key, item.text])
      )
    : localBuffers;
  /** @param {string} path - Unfinished declaration field
   * @returns {{text:string,set:(next:string)=>void}} Private input buffer */
  const pending = path => ({
    text: buffers[path] ?? '',
    /** @param {string} next - Unfinished input */
    set: next => {
      if (retained) {
        draft.setPending(path, next, true);
      } else {
        setBuffers({ ...buffers, [path]: next });
      }
    },
  });
  return { buffers, pending, setBuffers };
}
