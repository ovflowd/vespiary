import type { PaneHints } from '#providers/types.d.ts';

import type { PaneView, Wake } from './types.d.ts';

/** Text written into the prompt. */
export interface TypedText {
  kind: Wake['kind'];
  messageKey?: string;
  resend?: Wake['resend'];
  text: string;
  /** Decisions the text carried. */
  approvalRefs?: string[];
  /** Copies of the text the transcript showed before it was typed. */
  earlier?: number;
  /** The compact indicator the CLI showed for it, once verified. */
  chip?: string;
  at: number;
}

/** A live pane, as one pass saw it. */
export interface Seen {
  hints: PaneHints;
  view: PaneView;
  text: string;
  /** What the input box holds, null when it cannot be read. */
  input: string | null;
  /** It spent tokens since the last pass. */
  activity: boolean;
}

/** What the guard keeps to get itself unstuck. */
export interface UnstickState {
  /** What Vespiary last typed, to tell it from a person's draft later. */
  typed?: TypedText;
  /** Our own text found sitting in the prompt, without its words. */
  leftover?: { signature: string; since: number; tries: number };
  /** Since when it has been impossible to wake. */
  blocked?: { since: number; alerted: boolean; activeAt?: number };
  /** A busy pane's fingerprint, to notice one that stopped changing. */
  busySignature?: string;
}
