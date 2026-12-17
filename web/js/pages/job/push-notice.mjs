import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Why a job's branch was not pushed. The job can still have succeeded, so this
 * is the one place its page says the work stayed on the node that ran it.
 *
 * @param {{ reason: string | null }} props - The job's pushError
 * @returns {Markup} The notice, or nothing when the branch is fine
 */
export const PushNotice = ({ reason }) =>
  reason
    ? html`<div class="notice warn" role="status">
        <strong>Branch not pushed</strong>
        <p>${reason}</p>
      </div>`
    : null;
