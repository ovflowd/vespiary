import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { dismiss, toast, toastError } from '../lib/toast.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{id:string, label:string, provider:string, weight:number, autoHeadroom:number}} WeightedAccount */

const HELP =
  'Automatic picks use weight times remaining usage. Limited accounts are skipped. Set 0 for pinned runs only.';

/**
 * Preview a new weight against the entire provider pool, including accounts
 * on other pages of the table.
 *
 * @param {WeightedAccount} account - The edited account
 * @param {WeightedAccount[]} accounts - The pool from GET /accounts
 * @param {number} weight - Value being previewed
 */
const share = (account, accounts, weight) => {
  const others = accounts
    .filter(
      other => other.provider === account.provider && other.id !== account.id
    )
    .reduce((sum, other) => sum + other.weight * other.autoHeadroom, 0);
  const own = weight * account.autoHeadroom;
  const percent = own ? (100 * own) / (others + own) : 0;
  const rounded = percent > 0 && percent < 1 ? '<1' : Math.round(percent);
  return `${rounded}% of ${providerLabel(account.provider)} runs`;
};

/**
 * Keep a draft while an edit is in progress and allow one outstanding save.
 * @param {WeightedAccount} account - Edited account
 * @param {()=>void} reload - Refresh all shares
 */
const useWeight = (account, reload) => {
  const saved = useRef(account.weight);
  const [draft, setDraft] = useState(String(account.weight));
  const [saving, setSaving] = useState(false);
  const notice = useRef(0);
  const timer = useRef(
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  );
  useLayoutEffect(() => {
    saved.current = account.weight;
    setDraft(String(account.weight));
    return () => clearTimeout(timer.current);
  }, [account.id, account.weight]);

  /**
   * @param {number} weight - New weight
   * @param {boolean} [undo] - Restoring the previous value
   */
  const save = async (weight, undo = false) => {
    clearTimeout(timer.current);
    const previous = saved.current;
    if (saving || weight === previous) {
      return;
    }
    dismiss(notice.current);
    setDraft(String(weight));
    setSaving(true);
    try {
      await api.patch(`/accounts/${encodeURIComponent(account.id)}`, {
        weight,
      });
      saved.current = weight;
      reload();
      if (!undo) {
        notice.current = toast(
          `${account.label} weight set to ${weight}.`,
          'ok',
          () => void save(previous, true)
        );
      }
    } catch (error) {
      setDraft(String(previous));
      reload();
      toastError(error);
    } finally {
      setSaving(false);
    }
  };

  return { draft, saving, setDraft, timer, saved, save };
};

/**
 * Commit numeric typing after a short pause and slider changes on release.
 * @param {ReturnType<typeof useWeight>} state - Editor state
 */
const inputHandlers = ({ timer, setDraft, save, saved }) => {
  /** @param {Event} event - Stepper or slider input */
  const preview = event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    clearTimeout(timer.current);
    setDraft(input.value);
    const value = input.valueAsNumber;
    if (
      input.type === 'number' &&
      input.validity.valid &&
      Number.isInteger(value)
    ) {
      timer.current = setTimeout(() => void save(value), 350);
    }
  };
  /** @param {Event} event - Committed value */
  const commit = event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    if (!input.validity.valid || !Number.isInteger(input.valueAsNumber)) {
      setDraft(String(saved.current));
      return;
    }
    void save(input.valueAsNumber);
  };
  return { onInput: preview, onChange: commit };
};

/**
 * Adjust the next automatic draw. Preview while dragging and commit once
 * on release so responses cannot reorder the slider's intermediate values.
 *
 * @param {{account:WeightedAccount, accounts:WeightedAccount[], reload:()=>void}} props - Account, pool and refresh
 * @returns {Markup} Stepper, slider and expected share
 */
export const AccountWeight = ({ account, accounts, reload }) => {
  const state = useWeight(account, reload);
  const { draft, saving } = state;
  if (!isAdmin()) {
    return html`<span>${account.weight}</span>`;
  }

  const value = Number(draft);
  const valid =
    draft !== '' && Number.isInteger(value) && value >= 0 && value <= 100;
  const message = valid
    ? share(account, accounts, value)
    : 'Enter a whole number from 0 to 100.';
  const controls = {
    min: 0,
    max: 100,
    step: 1,
    disabled: saving,
    ...inputHandlers(state),
  };
  return html`<div class="account-weight small">
    <div>
      <${Tooltip} content=${HELP}>
        <input
          type="number"
          aria-label=${`Weight for ${account.label}`}
          value=${draft}
          ...${controls}
        />
      <//>
      <input
        type="range"
        aria-label=${`Adjust weight for ${account.label}`}
        value=${valid ? value : account.weight}
        ...${controls}
      />
    </div>
    <span role="status" class="muted">${saving ? 'Saving…' : message}</span>
  </div>`;
};
