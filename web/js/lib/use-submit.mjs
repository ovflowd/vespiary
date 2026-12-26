import { signal as createSignal } from '@preact/signals';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { ApiError, fieldErrors } from './api.mjs';

/** @import { Submission } from '../types.d.ts' */

/**
 * The message of a failed submit.
 *
 * @param {unknown} error - What the action threw
 * @returns {string} Its message
 */
const messageOf = error => /** @type {Error} */ (error).message;

/** @import { Signal } from '@preact/signals' */

/** @typedef {Omit<Submission, 'onSubmit' | 'run'>} SubmitStatus */
/** @typedef {{ status: Signal<SubmitStatus>, complete?: (result: any) => void | Promise<void>, setPending?: (pending: boolean) => void }} SubmitState */

/**
 * Creates the state for a form submission.
 * @returns {SubmitState} The submission state
 */
export const newSubmitState = () => ({
  status: createSignal({ busy: false, error: null, errors: {} }),
});

/**
 * Runs form actions under one pending guard, with inline field errors from
 * E_INVALID and a general error otherwise.
 *
 * @template T
 * @param {() => Promise<T>} action - Runs on submit, with the latest render's values
 * @param {{ savesDraft?: boolean, describe?: (error: unknown) => string, onSuccess?: (value: T) => void | Promise<void>, setPending?: (pending: boolean) => void, retained?: SubmitState, onSaved?: () => void }} [options]
 * - Error text, completion while mounted, the dialog's close lock and optional
 * state kept outside the form
 * @returns {Submission} State to render and handlers for submit and other actions
 */
export const useSubmit = (action, options = {}) => {
  const [local] = useState(newSubmitState);
  const { retained, onSaved, onSuccess, setPending } = options;
  const state = retained ?? local;
  const { status } = state;
  const view = status.value;
  const describe = options.describe ?? messageOf;
  const complete = useRef(onSuccess);
  complete.current = onSuccess;

  useLayoutEffect(() => {
    /**
     * @param {T} result - The saved value
     * @returns {void | Promise<void> | undefined} The completion handler's result, if a handler is registered.
     */
    state.complete = result => complete.current?.(result);
    state.setPending = setPending;
    if (status.peek().busy) {
      setPending?.(true);
    }
    return () => {
      if (status.peek().busy) {
        setPending?.(false);
      }
      delete state.complete;
      delete state.setPending;
    };
  }, [state, setPending]);

  /** @param {() => Promise<unknown>} task - The action to run while locked
   * @param {HTMLFormElement|null} [form] - Submitted form */
  const run = async (task, form = null) => {
    if (status.peek().busy) {
      return;
    }

    state.setPending?.(true);
    status.value = { busy: true, errors: {}, error: null };
    try {
      const result = await task();
      const finish = state.complete;
      if (options.savesDraft) {
        form?.dispatchEvent(new Event('draftsaved', { bubbles: true }));
      }
      onSaved?.();
      await finish?.(result);
    } catch (caught) {
      status.value = {
        busy: true,
        errors: caught instanceof ApiError ? fieldErrors(caught.details) : {},
        error: describe(caught),
      };
    } finally {
      status.value = { ...status.peek(), busy: false };
      state.setPending?.(false);
    }
  };

  /**
   * @param {SubmitEvent} event - The form's submit event
   * @returns {Promise<void>} Resolves when submission and any validation handling finish.
   */
  const onSubmit = event => {
    event.preventDefault();
    return run(action, /** @type {HTMLFormElement} */ (event.target));
  };

  return { ...view, onSubmit, run };
};
