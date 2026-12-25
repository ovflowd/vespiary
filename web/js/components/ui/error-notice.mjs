import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { Notice } from '../notice.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Shows a failed load, with a retry button when it can be retried.
 *
 * @param
 * {{ error: Error | null | undefined, retry?: () => void, title?: string }}
 * props - The error, a retry action and a heading
 * @returns {Markup} An alert, or nothing without an error
 */
export const ErrorNotice = ({
  error,
  retry,
  title = 'Something went wrong',
}) => {
  if (!error) {
    return null;
  }

  return html`<${Notice} tone="danger" role="alert" title=${title}>
    <p>${error.message}</p>
    ${retry ? html`<button type="button" class="small" onClick=${retry}><${Icon} name="refresh" />Try again</button>` : null}
  <//>`;
};
