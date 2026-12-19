import { useImperativeHandle, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { TextField } from './fields.mjs';
import { RowAction } from './row-actions.mjs';
import { Badge } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A job's priority as a badge, only when it is not the default 0: high or
 * low, the number in the tooltip.
 *
 * @param {{ priority: number }} props - The priority
 * @returns {Markup} The badge, or nothing at 0
 */
export const PriorityBadge = ({ priority }) => {
  if (!priority) {
    return null;
  }

  return html`<${Badge}
    tone=${priority > 0 ? 'warn' : 'neutral'}
    plain=${true}
    detail=${`Priority ${priority}. Higher runs first.`}
    >${priority > 0 ? 'high' : 'low'}<//
  >`;
};

/**
 * Opens the job priority editor from the row's actions.
 * @param {{job:any, denied?:string|null, show:()=>void}} props - Job and editor trigger
 * @returns {Markup} The action button
 */
export const PriorityButton = ({ job, denied, show }) =>
  html`<${RowAction}
    icon="flag"
    title="Priority"
    label=${`Priority of ${job.title}`}
    denied=${denied}
    onClick=${show}
  />`;

/**
 * Sets a waiting job's priority in a small dialog. The job goes to the end of
 * its new priority, as `vespiary queue prio` does.
 *
 * @param {{job:any, reload:()=>void, showRef:import('preact').RefObject<(() => void) | null>}} props - Job, refresh and editor trigger
 * @returns {Markup} The dialog
 */
export const PriorityDialog = ({ job, reload, showRef }) => {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(String(job.priority));
  const priority = Number(value);
  const valid =
    value.trim() !== '' &&
    Number.isInteger(priority) &&
    Math.abs(priority) <= 1000;

  /** Opens the dialog with the job's current priority. */
  const show = () => {
    setValue(String(job.priority));
    setOpen(true);
  };
  useImperativeHandle(showRef, () => show, [job]);
  /** Saves the priority, then closes. */
  const save = async () => {
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/priority`, {
        priority,
      });
      toast(`Priority of “${job.title}” set to ${priority}.`, 'ok');
      setOpen(false);
      reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<${Modal}
    open=${open}
    title="Job priority"
    onClose=${() => setOpen(false)}
    onSubmit=${save}
  >
    <${TextField}
      label="Priority"
      type="number"
      min=${-1000}
      max=${1000}
      value=${value}
      onInput=${setValue}
      required=${true}
      hint="Higher runs first (-1000 to 1000). The job goes to the end of its new priority."
      error=${
        valid || value.trim() === ''
          ? null
          : 'A whole number from -1000 to 1000.'
      }
    />
    <${DialogActions}
      onCancel=${() => setOpen(false)}
      label="Set priority"
      disabled=${!valid || priority === job.priority}
    />
  <//>`;
};
