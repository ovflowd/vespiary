import type {
  ProviderAdapter,
  SetupScreen,
  UsageLimit,
} from '#providers/types.d.ts';

import type { TranscriptCursor } from '../types.d.ts';

/** Runs one tmux command (arguments after `-L <socket>`); rejects on a non-zero exit. */
/** `input` is written to the client's stdin (`load-buffer -`). */
export type TmuxRunner = (args: string[], input?: string) => Promise<string>;

export interface PaneState {
  columns?: number;
  height?: number;
  /** The program exited; the pane stays (remain-on-exit) so its output can be read. */
  dead: boolean;
  exitStatus: number | null;
}

export type Presence = 'present' | 'absent' | 'unknown';

export type TmuxProbe =
  | { state: 'present'; pane: PaneState }
  | { state: 'absent' | 'unknown' };

export interface Tmux {
  probe: () => Promise<TmuxProbe>;
  socket: string;
  session: string;
  /** The session exists and its program still runs. */
  hasSession: () => Promise<boolean>;
  /** Null: no session. */
  paneState: () => Promise<PaneState | null>;
  newSession: (options: {
    cwd: string;
    argv: string[];
    width?: number;
    height?: number;
  }) => Promise<void>;
  resize?: (size: { columns: number; rows: number }) => Promise<boolean>;
  killSession: () => Promise<void>;
  captureWithCursor?: () => Promise<CursorCapture>;
  /** How long ago an attached terminal last typed, null with none attached. */
  clientIdleMs?: () => Promise<number | null>;
  capture: (options?: { lines?: number; ansi?: boolean }) => Promise<string>;
  sendLine: (text: string) => Promise<void>;
  /** Pastes text of any length, newlines included, as one bracketed paste. */
  pasteText: (text: string, leading?: () => boolean) => Promise<void>;
  sendKeys: (...keys: string[]) => Promise<void>;
}

/** The cursor's zero-based row and column within the physical capture. */
export interface CursorCapture {
  text: string;
  cursorRow: number;
  cursorColumn: number;
  /** Number of scrollback rows above the bounded capture. */
  firstRow?: number;
}

export interface DoctorState {
  phase: 'watching' | 'wake attempted' | 'recovery attempted' | 'gave up';
  since: number;
  lastStatusAt: number | null;
  blocked: boolean;
  blockedReason?: string;
  episodeKeys?: string[];
  waiting: Record<string, number>;
}

export interface PaneView {
  busy: boolean;
  ready: boolean;
  dialog: boolean;
  screen: SetupScreen | null;
  limited: UsageLimit | null;
  /** A select prompt that is not a permission dialog or a sign-in screen. */
  prompt: PanePrompt | null;
}

/** A select prompt the CLI waits on. Vespiary reports it, never answers it. */
export interface PanePrompt {
  /** The id of the prompt the provider names, or null for any other. */
  id?: string | null;
  /** Its question or title. */
  title: string;
  /** Its option labels, as far as the pane shows them. */
  options: string[];
}

/** Where a tmux session's usage is counted from. */
export interface UsageSource {
  provider: string;
  accountId: string | null;
  parseLine: ProviderAdapter['parseOutputLine'];
  cursor: TranscriptCursor;
}
