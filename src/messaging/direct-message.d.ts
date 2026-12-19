import type { NotificationVisibility } from '#services/types.d.ts';
export interface DirectMessage extends NotificationVisibility {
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
