import type { NotificationVisibility } from '#services/types.d.ts';
/** Authorize and synchronously start a content submission, once per attempt. */
export type DispatchDm = <T>(send: () => Promise<T>) => Promise<T>;

export interface DirectMessage extends NotificationVisibility {
  sourceMessageId?: string;
  dispatch?: DispatchDm;
  to: string;
  text: string;
  chatId?: string | null;
  /** What it is, for a platform that shows more than text (the dashboard). */
  kind?: string;
  /** The approval it announces. */
  ref?: string | null;
  /** The request it answers. */
  requestId?: string | null;
}
