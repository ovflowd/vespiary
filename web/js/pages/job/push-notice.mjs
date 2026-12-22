import { Notice } from '../../components/notice.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Why a job's branch was not pushed. The job can still have succeeded, so this
 * is the one place its page says the work stayed on the node that ran it.
 *
 * @param {{ reason: string | null, commit?:string|null }} props - The job's pushError
 * @returns {Markup} The notice, or nothing when the branch is fine
 */
export const PushNotice = ({ reason, commit }) =>
  reason
    ? html`<${Notice} tone="warn" role="status" title="Branch not pushed">
        <p>${reason}</p>
        ${commit && html`<p>Saved commit <code>${commit}</code>. An admin can use Push again after resolving the refusal.</p>`}
      <//>`
    : null;
