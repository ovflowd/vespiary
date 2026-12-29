import { useEffect, useImperativeHandle, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { draftFields, useDraftForm } from '../lib/use-draft-form.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { DraftStatus } from './draft-status.mjs';
import { TextField } from './fields/text-field.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/** @param {number} priority - Stored numerical priority
 * @returns {'P0'|'P1'|'P2'|'P3'} Display tier, most urgent first */
export function priorityTier(priority) {
  if (priority >= 900) {
    return 'P0';
  }
  if (priority > 0) {
    return 'P1';
  }
  return priority < 0 ? 'P3' : 'P2';
}

const priorityTones = /** @type {const} */ ({
  P0: 'danger',
  P1: 'warn',
  P2: 'neutral',
  P3: 'neutral',
});

/** @param {{priority?:number}} props - Stored priority, if supplied
 * @returns {Markup} Shared priority badge with its exact value */
export const PriorityBadge = ({ priority }) => {
  if (priority === undefined) {
    return null;
  }
  const tier = priorityTier(priority);
  return html`<${Badge}
    tone=${priorityTones[tier]}
    plain
    focusable
    detail=${`Priority ${priority}. Larger numbers run first.`}
    >${tier}<//
  >`;
};

/**
 * Sets a waiting job's priority in a small dialog. The job goes to the end of
 * its new priority, as `vespiary queue prio` does.
 *
 * @param {{job:any, reload:()=>void, showRef:RefObject<(() => void) | null>}} props - Job, refresh and editor trigger
 * @returns {Markup} The dialog
 */
export const PriorityDialog = ({ job, reload, showRef }) => {
  const [open, setOpen] = useState(false);
  const initial = { priority: String(job.priority) };
  const draft = useDraftForm({
    key: 'queue-priority',
    entityId: job.id,
    serverValue: initial,
    revision: job.updatedAt,
    fields: draftFields(initial),
  });
  const value = draft.values.priority;
  const priority = Number(value);
  const valid =
    value.trim() !== '' &&
    Number.isInteger(priority) &&
    Math.abs(priority) <= 1000;

  useImperativeHandle(showRef, () => () => setOpen(true), []);
  // The dialog goes away when the job starts, and its draft with it.
  useEffect(
    () => () => {
      if (draft.isDirty()) {
        draft.discard();
      }
    },
    []
  );
  /** Closes this editor. One number is not worth keeping as a draft. */
  const close = () => {
    draft.discard();
    setOpen(false);
  };
  const save = savePriority(draft, { job, priority, reload, close });

  return html`<${Modal}
    open=${open}
    title="Job priority"
    onClose=${close}
    onSubmit=${save}
    busy=${draft.busy}
  >
    <${TextField}
      label="Priority"
      type="number"
      min=${-1000}
      max=${1000}
      value=${value}
      onInput=${draft.set('priority')}
      required=${true}
      hint="Larger numbers run first (-1000 to 1000). The job goes to the end of its new priority."
      error=${
        valid || value.trim() === ''
          ? null
          : 'A whole number from -1000 to 1000.'
      }
    />
    <${DraftStatus} form=${draft} />
    <${DialogActions}
      onCancel=${close}
      label="Set priority"
      disabled=${!valid || draft.busy || !draft.dirty}
    />
  <//>`;
};

/** @param {ReturnType<typeof useDraftForm>} draft - Edited priority
 * @param {{job:any,priority:number,reload:()=>void,close:()=>void}} options - Dialog callbacks
 * @returns {() => Promise<void>} Callback that runs the deferred operation.
 */
function savePriority(draft, { job, priority, reload, close }) {
  /** Saves the priority and keeps the editor open for any later edits. */
  return async () => {
    try {
      const saved = await draft.save(async ({ patch, revision }) => {
        const result = await api.post(
          `/jobs/${encodeURIComponent(job.id)}/priority`,
          {
            priority: Number(patch.priority),
          },
          {
            headers:
              revision === undefined
                ? undefined
                : { 'if-match': String(revision) },
          }
        );
        return {
          value: { priority: String(result.priority) },
          revision: result.updatedAt,
        };
      });
      if (saved) {
        toast(`Priority of “${job.title}” set to ${priority}.`, 'ok');
        if (!draft.isDirty()) {
          close();
        }
        reload();
      }
    } catch (error) {
      toastError(error);
    }
  };
}
