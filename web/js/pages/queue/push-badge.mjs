import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';
import { pushLine, readPush } from '../../lib/push-outcome.mjs';

/** @import { PushFields } from '../../lib/push-outcome.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * Flags a job whose branch was not pushed next to its state badge, so a job
 * that succeeded does not read as delivered. The tooltip says where the work
 * is and why; the job page has the next step.
 *
 * @param {{ job: PushFields }} props - The job
 * @returns {Markup} The badge, or nothing when the branch is fine
 */
export const PushBadge = ({ job }) => {
  const push = readPush(job);
  if (!push) {
    return null;
  }
  // A project that keeps its branches chose that: no failure to warn about,
  // and no reason beyond the one the line already gives.
  const local = push.cause === 'local';
  const detail = local ? pushLine(push) : `${pushLine(push)}. ${push.reason}`;
  const look = local ? { plain: true } : { icon: 'alert' };

  return html` <${Badge} tone="warn" ...${look} detail=${detail}
    >Not pushed<//
  >`;
};
