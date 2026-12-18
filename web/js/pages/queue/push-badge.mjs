import { Badge } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Flags a job whose branch was not pushed next to its state badge; the reason
 * is in the tooltip here and in full on the job page.
 *
 * @param {{ reason: string | null }} props - The job's pushError
 * @returns {Markup} The badge, or nothing when the branch is fine
 */
export const PushBadge = ({ reason }) => {
  if (!reason) {
    return null;
  }

  const detail = `Branch not pushed: ${reason}`;

  return html` <${Badge} tone="warn" plain=${true} detail=${detail}
    >not pushed<//
  >`;
};
