import { useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RunnerKind } from './types.d.ts' */

/**
 * Whether an action restarts what a pool runs: a restart, or a start of a
 * failed pool, which restarts everything in it.
 *
 * @param {any} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether it restarts
 */
const restarts = (pool, action) =>
  action === 'restart' ||
  (action === 'start' && pool.status?.state === 'failed');

/**
 * How many slots of a pool, or one of them, hold live work by its kind.
 *
 * @param {any} pool - The pool with its slots
 * @param {RunnerKind} kind - Its kind
 * @param {number} [slot] - One slot
 * @returns {number} The live slots
 */
const liveSlots = (pool, kind, slot) =>
  (pool.slots ?? []).filter(
    (/** @type {any} */ item) =>
      (slot === undefined || item.n === slot) &&
      kind.liveStates.includes(item.status?.state)
  ).length;

/**
 * Whether an action ends live work, as the API decides by the pool's kind.
 *
 * @param {any} pool - The pool
 * @param {RunnerKind} kind - Its kind
 * @param {string} action - The action
 * @returns {boolean} Whether to ask first
 */
const endsLiveWork = (pool, kind, action) =>
  kind.endingActions.includes(restarts(pool, action) ? 'restart' : action);

/** How a confirmation names an action that ends live work. */
const ACTION_NAMES = /** @type {Record<string, [string, string]>} */ ({
  drain: ['Drain', 'Draining'],
  stop: ['Stop', 'Stopping'],
  restart: ['Restart', 'Restarting'],
  start: ['Restart', 'Restarting'],
});

/**
 * Asks before an action that ends live work, naming what ends in the
 * kind's own words, and pointing to a drain where a drain would not.
 *
 * @param {RunnerKind} kind - The pool's kind
 * @param {{ action: string, target: string, live: number }} what - The
 * action, what it acts on, and how much live work it ends
 * @returns {Promise<boolean>} Whether the user agreed
 */
const confirmEnding = (kind, { action, target, live }) => {
  const [verb, gerund] = ACTION_NAMES[action] ?? ['Restart', 'Restarting'];
  const ends = kind.ending.replaceAll('{n}', String(live));
  const drain = kind.endingActions.includes('drain')
    ? ''
    : ' Drain instead to let them finish.';

  return confirmAction({
    title: `${verb} ${target}?`,
    body: `${gerund} ${target} ${ends}.${drain}`,
    confirmLabel: `${verb} anyway`,
    danger: true,
    typed: target,
  });
};

/**
 * Runs a lifecycle action. One that ends live work names it and asks
 * first; anything else runs at once.
 *
 * @param {{ pool: any, kind: RunnerKind }} target - The pool and its kind
 * @param {string} action - start, stop, restart or drain
 * @param {number} [slot] - One slot instead of the pool
 * @returns {Promise<boolean>} False when the user backed out
 */
export const runAction = async ({ pool, kind }, action, slot) => {
  const target = slot === undefined ? pool.name : `${pool.name}/${slot}`;
  const live = liveSlots(pool, kind, restarts(pool, action) ? undefined : slot);
  let force = false;

  if (endsLiveWork(pool, kind, action) && live > 0) {
    const ok = await confirmEnding(kind, { action, target, live });

    if (!ok) {
      return false;
    }

    force = true;
  }

  await api.post(
    `/runners/${encodeURIComponent(pool.name)}/${action}`,
    slot === undefined ? { force } : { slot, force }
  );
  toast(`${target}: ${action} requested.`, 'ok');

  return true;
};

/**
 * The choice to delete a pool's stored secret with it, unticked as in the
 * CLI (`runners rm --delete-secret`).
 *
 * @param {{ label: string, onChange: (checked: boolean) => void }} props
 * - What the secret is, and where the choice goes
 * @returns {Markup} The field
 */
const DeleteSecretChoice = ({ label, onChange }) => {
  const [checked, setChecked] = useState(false);

  return html`<${CheckField}
    label=${`Also delete the stored ${label}`}
    hint="Otherwise it stays stored, encrypted and unused. Nothing can reach it once the pool is gone."
    checked=${checked}
    onChange=${(/** @type {boolean} */ value) => {
      setChecked(value);
      onChange(value);
    }}
  />`;
};

/**
 * Removes a stopped pool after a typed confirmation that says what its
 * kind loses, and deletes its stored secret too when asked.
 *
 * @param {{ pool: any, kind: RunnerKind }} target - The pool and its kind
 * @returns {Promise<boolean>} False when the user backed out
 */
export const removePool = async ({ pool, kind }) => {
  let deleteSecret = false;
  const secret = pool.hasSecret ? kind.secret : null;
  const ok = await confirmAction({
    title: `Remove runner pool ${pool.name}?`,
    body: html`<p>${kind.removal}</p>
      ${
        secret
          ? html`<${DeleteSecretChoice}
              label=${secret.label}
              onChange=${(/** @type {boolean} */ value) => {
                deleteSecret = value;
              }}
            />`
          : null
      }`,
    confirmLabel: 'Remove pool',
    danger: true,
    typed: pool.name,
  });

  if (ok && deleteSecret) {
    await api.del(
      `/runners/${encodeURIComponent(pool.name)}?deleteSecret=true`
    );
  } else if (ok) {
    await api.del(`/runners/${encodeURIComponent(pool.name)}`);
  }

  if (ok) {
    toast(`${pool.name} removed.`, 'ok');
  }

  return ok;
};
