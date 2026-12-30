import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { Notice } from '../../components/notice.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Keeps what the owner reviews on screen: another tab, the CLI or a script can
 * save it meanwhile, and the page follows every change.
 *
 * @template T
 * @param {T} saved - What is saved now, or nothing
 * @param {string | undefined} revision - Which version of it that is
 * @param {boolean} [visible] - Whether he can see it, as the review begins then
 * @returns {{ shown: T, changed: boolean, accept: () => void, restart: () => void }}
 * What to show, whether another version was saved since, a way to go on with
 * that one, and one to begin with whatever comes next
 */
export const useReview = (saved, revision, visible = true) => {
  const [reviewed, review] = useState(
    /** @type {{ revision?: string } | null} */ (null)
  );
  const kept = useRef(saved);
  const changed = Boolean(saved && reviewed && reviewed.revision !== revision);

  if (saved && !changed) {
    kept.current = saved;
  }

  /**
   * Goes on with what is saved now.
   *
   * @returns {void} Nothing; the review takes the saved revision.
   */
  const accept = () => review({ revision });
  /**
   * Begins again with whatever comes next, such as what this page saved.
   *
   * @returns {void} Nothing; the review starts over.
   */
  const restart = () => review(null);

  useLayoutEffect(() => {
    if (saved && visible && !reviewed) {
      accept();
    }
  });

  return { shown: saved && kept.current, changed, accept, restart };
};

/**
 * Says that what is on screen is no longer what is saved.
 *
 * @param {{ what: string, onShow: () => void }} props - What changed, and how
 * to show the new one
 * @returns {Markup} The notice
 */
export const ChangedNotice = ({ what, onShow }) =>
  html`<${Notice}
    tone="warn"
    role="alert"
    class="stack"
    title=${`The saved ${what} changed. Review it again.`}
  >
    <div>
      <button type="button" class="small" onClick=${onShow}>
        Show the new ${what}
      </button>
    </div>
  <//>`;

/**
 * What the owner may do with a declaration, locked while another one is saved
 * than he sees. The controls stay, as they hold his edits.
 *
 * @param {{ changed: boolean, onShow: () => void, children: Markup }} props
 * - Whether it changed, how to show the new one, and the controls
 * @returns {Markup} The controls, below a notice while they are locked
 */
export const ReviewLock = ({ changed, onShow, children }) =>
  html`${changed ? html`<${ChangedNotice} what="declaration" onShow=${onShow} />` : null}
    <fieldset class="form-lock" disabled=${changed}>${children}</fieldset>`;
