import { useEffect, useRef, useState } from 'preact/hooks';

import { sameValue } from '../../lib/draft-store.mjs';
import { numberInput } from '../../lib/format.mjs';
import { needsForce } from '../../lib/settings.mjs';
import { kindView } from './kinds/index.mjs';

/**
 * @import {
 *   KindView,
 *   PoolDraft,
 *   RunnerKind,
 *   SaveEffects,
 * } from './types.d.ts'
 */

/**
 * The nodes a new pool of a kind can go on: those with the runners
 * capability, satellites only for a kind the primary drives over their
 * tunnel (GitHub Actions), as the server refuses the others there.
 *
 * @param {any[]} nodes - The nodes the API lists
 * @param {RunnerKind | undefined} kind - The kind chosen
 * @returns {any[]} The nodes to offer
 */
export const poolNodes = (nodes, kind) =>
  nodes.filter(
    node =>
      (node.capabilities ?? []).includes('runners') &&
      (node.role !== 'satellite' || kind?.satellites === true)
  );

/**
 * A form's values for a new pool of a kind: one slot, MCP on, the kind's
 * defaults.
 *
 * @param {string} kind - The kind
 * @returns {PoolDraft} The values
 */
const newDraft = kind => ({
  kind,
  node: '',
  name: '',
  instances: '1',
  label: '',
  mcp: true,
  options: kindView(kind).options(null),
  credential: kindView(kind).credential(null),
});

/**
 * A form's values for a pool as it is. Credentials start empty: nothing
 * stored is ever shown.
 *
 * @param {any} pool - The pool
 * @returns {PoolDraft} The values
 */
const poolDraft = pool => ({
  kind: pool.kind,
  node: pool.nodeId,
  name: pool.name,
  instances: String(pool.instances),
  label: pool.label ?? '',
  mcp: pool.mcpEnabled,
  options: kindView(pool.kind).options(pool),
  credential: kindView(pool.kind).credential(pool),
});

/**
 * Values with the ones nobody touched moved on.
 *
 * @param {Record<string, any>} current - The values now
 * @param {Record<string, any>} from - What an untouched value still is
 * @param {Record<string, any>} to - What it becomes
 * @returns {Record<string, any>} The values
 */
const moveOn = (current, from, to) =>
  Object.fromEntries(
    Object.keys({ ...current, ...to }).map(key => [
      key,
      sameValue(current[key], from[key]) ? to[key] : current[key],
    ])
  );

/**
 * A pool form's values with a change-handler factory for the pool's own
 * fields, its options and its credential inputs. Choosing another kind
 * starts from that kind's defaults. A pool's page stays open, so values
 * nobody touched follow settings saved meanwhile, here or elsewhere: saving
 * older ones would put them back.
 *
 * @param {any} pool - The pool, or null for a new one
 * @param {string} kind - The kind a new pool starts as
 * @returns {{ draft: PoolDraft, set: (key: keyof PoolDraft) => (value: any)
 * => void, setOption: (key: string) => (value: any) => void,
 * setCredential: (key: string) => (value: string) => void,
 * saved: (sent: PoolDraft) => void }} The values, their setters, and what
 * takes the values just saved
 */
export const usePoolDraft = (pool, kind) => {
  const [draft, setDraft] = useState(() =>
    pool === null ? newDraft(kind) : poolDraft(pool)
  );
  const untouched = useRef(draft);

  /**
   * Moves every value nobody touched on.
   *
   * @param {PoolDraft} from - What an untouched value still is
   * @param {PoolDraft} to - What it becomes
   * @returns {void}
   */
  const follow = (from, to) => {
    untouched.current = to;
    setDraft(
      current =>
        /** @type {PoolDraft} */ ({
          ...moveOn(current, from, to),
          options: moveOn(current.options, from.options, to.options),
          credential: moveOn(
            current.credential,
            from.credential,
            to.credential
          ),
        })
    );
  };

  const stored = pool === null ? draft : poolDraft(pool);

  useEffect(() => {
    if (pool !== null && !sameValue(stored, untouched.current)) {
      follow(untouched.current, stored);
    }
  }, [pool]);

  /**
   * A change handler for one of the pool's own fields.
   *
   * @param {keyof PoolDraft} key - The field
   * @returns {(value: any) => void} The handler
   */
  const set = key => value =>
    setDraft(current =>
      key === 'kind'
        ? { ...newDraft(value), node: current.node, name: current.name }
        : { ...current, [key]: value }
    );

  /**
   * A change handler for one option.
   *
   * @param {string} key - The option
   * @returns {(value: any) => void} The handler
   */
  const setOption = key => value =>
    setDraft(current => ({
      ...current,
      options: { ...current.options, [key]: value },
    }));

  /**
   * A change handler for one credential input.
   *
   * @param {string} key - The input
   * @returns {(value: string) => void} The handler
   */
  const setCredential = key => value =>
    setDraft(current => ({
      ...current,
      credential: { ...current.credential, [key]: value },
    }));

  /**
   * Empties the credential inputs the server now has, and counts what was
   * sent as untouched. Anything typed since stays.
   *
   * @param {PoolDraft} sent - The values sent
   * @returns {void}
   */
  const saved = sent =>
    follow(sent, { ...sent, credential: kindView(sent.kind).credential(pool) });

  return { draft, set, setOption, setCredential, saved };
};

/**
 * The body of `POST /runners` from a form, as `vespiary runners add` sends
 * it.
 *
 * @param {PoolDraft} draft - The form
 * @param {KindView} view - The kind's view
 * @returns {Record<string, unknown>} The body
 */
export const addBody = (draft, view) => {
  const name = draft.name.trim();
  const label = draft.label.trim();
  const secret = view.toSecret(draft);

  return {
    kind: draft.kind,
    node: draft.node,
    ...(name ? { name } : {}),
    instances: numberInput(draft.instances, 1),
    ...(view.usesLabel && label ? { label } : {}),
    mcp: draft.mcp,
    ...(secret === undefined ? {} : { secret }),
    options: view.toOptions(draft, null),
  };
};

/**
 * The body of `PATCH /runners/:pool` from a form, as `vespiary runners set`
 * sends it; the secret goes on its own.
 *
 * @param {PoolDraft} draft - The form
 * @param {{ view: KindView, mcp: boolean, pool: any }} kind - The kind's
 * view, whether it has MCP, and the pool
 * @returns {Record<string, unknown>} The body
 */
export const changeBody = (draft, { view, mcp, pool }) => ({
  instances: numberInput(draft.instances, pool.instances),
  ...(view.usesLabel ? { label: draft.label.trim() || null } : {}),
  ...(mcp ? { mcp: draft.mcp } : {}),
  options: view.toOptions(draft, pool),
});

/**
 * What of a change a running pool reads only when it starts: a changed
 * option; MCP access for a kind whose slots are long-running servers
 * (Codex), as other kinds hand MCP out per session; and a new secret its
 * kind reads only then (Claude's orchestrator).
 *
 * @param {RunnerKind} kind - The pool's kind
 * @param {any} pool - The pool as it was
 * @param {{ body: Record<string, any>, secret: boolean }} change - The
 * change, and whether a new secret was sent
 * @returns {string[]} What it keeps until a restart
 */
const readAtStart = (kind, pool, { body, secret }) => {
  const options = Object.entries(body.options ?? {}).some(
    ([key, value]) =>
      JSON.stringify(value ?? null) !==
      JSON.stringify(pool.options?.[key] ?? null)
  );
  const mcp =
    kind.shape === 'standalone' &&
    body.mcp !== undefined &&
    body.mcp !== pool.mcpEnabled;

  return [
    kind.restartForOptions && options ? 'options' : null,
    kind.restartForOptions && mcp ? 'MCP access' : null,
    secret && kind.secret?.readAtStart ? kind.secret.label : null,
  ].filter(item => item !== null);
};

/**
 * What to say when a running pool reads a change only when it restarts,
 * which Vespiary leaves to the admin since a restart may end live work.
 *
 * @param {RunnerKind | undefined} kind - The pool's kind
 * @param {any} pool - The pool as it was
 * @param {{ body: Record<string, any>, secret: boolean }} change - The
 * change, and whether a new secret was sent
 * @returns {string | null} The text, or null when nothing waits
 */
export const restartText = (kind, pool, change) => {
  if (!kind || pool.desired !== 'running') {
    return null;
  }

  const what = readAtStart(kind, pool, change);
  const last = what.pop();

  if (last === undefined) {
    return null;
  }

  const listed = what.length > 0 ? `${what.join(', ')} and ${last}` : last;

  return `${pool.name} keeps its old ${listed} until it restarts: ${kind.restartLabel}.`;
};

/**
 * Changes a pool: its secret first when one was typed, so one the server
 * refuses leaves the pool as it was (never a GitHub pool that stopped using
 * its git account without a credential of its own), then its fields. A
 * shrink the API refuses until confirmed (it resets the slots it drops) is
 * asked about in the API's words, then sent with `force`.
 *
 * @param {{ pool: any, body: Record<string, unknown>, secret: string |
 * undefined }} change - The pool, the fields and the secret
 * @param {SaveEffects} effects - The API, the confirmation and the toasts
 * @returns {Promise<boolean>} False when the user backed out
 */
export const savePool = async ({ pool, body, secret }, effects) => {
  const name = encodeURIComponent(pool.name);

  if (secret !== undefined) {
    await effects.api.put(`/runners/${name}/secret`, { secret });
  }

  try {
    await effects.api.patch(`/runners/${name}`, body);
  } catch (error) {
    if (!needsForce(error)) {
      throw error;
    }

    const ok = await effects.confirm({
      title: `Shrink ${pool.name}?`,
      body: `${/** @type {Error} */ (error).message}.`,
      confirmLabel: 'Shrink',
      danger: true,
      typed: pool.name,
    });

    if (!ok) {
      if (secret !== undefined) {
        effects.toast(
          `${pool.name}: the new secret is saved, nothing else.`,
          'info'
        );
      }

      return false;
    }

    await effects.api.patch(`/runners/${name}?force=true`, body);
  }

  return true;
};
