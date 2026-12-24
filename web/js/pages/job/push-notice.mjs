import { Notice } from '../../components/notice.mjs';
import { html } from '../../lib/html.mjs';
import { DOCS_BASE, readPush, TLS_DOCS } from '../../lib/push-outcome.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The next step, with the page it names as a link.
 *
 * @param {{ text: string }} props - The step
 * @returns {Markup} The paragraph
 */
const NextStep = ({ text }) => {
  const [before, after] = text.split(TLS_DOCS);
  return after === undefined
    ? html`<p>${text}</p>`
    : html`<p>
        ${before}<a
          href=${`${DOCS_BASE}${TLS_DOCS}#private-hosts-and-tls`}
          target="_blank"
          rel="noreferrer"
          >${TLS_DOCS}</a
        >${after}
      </p>`;
};

/**
 * Why a job's branch was not pushed. The job can still have succeeded, so this
 * says first that the work stayed on the node that ran it, then why, then what
 * to do for that cause.
 *
 * @param {{ reason: string | null, commit?:string|null }} props - The job's pushError
 * @returns {Markup} The notice, or nothing when the branch is fine
 */
export const PushNotice = ({ reason, commit }) => {
  const push = readPush({ pushError: reason });
  if (!push) {
    return null;
  }
  const title = push.node
    ? `Work saved on node ${push.node}, not pushed`
    : 'Branch not pushed';
  return html`<${Notice} tone="warn" role="status" title=${title}>
    <p>${push.reason}</p>
    ${push.next && html`<${NextStep} text=${push.next} />`}
    ${commit && html`<p>Saved commit <code>${commit}</code></p>`}
  <//>`;
};
