import type { z } from 'zod';

import type { auditEntrySchema } from './audit.mjs';
import type { editChangeSchema } from './edit-change.mjs';
import type { gateConfigSchema, hookInputSchema } from './gate-config.mjs';

export type GateDecision = 'deny' | 'ask';

/** A rule's verdict on one tool call; null means no opinion. */
export type GateVerdict = { decision: GateDecision; why: string } | null;

/** The compiled rules one gate evaluation runs with. */
export interface GateRules {
  enabled: boolean;
  extraDeny: RegExp[];
  extraAsk: RegExp[];
  /** Absolute paths (files or directories) of Vespiary's own secrets. */
  protectedPaths: string[];
  /** Absolute paths whose edits need approval (config, instructions). */
  protectedEditPaths: string[];
}

/** What the security module writes to `$VESPIARY_HOME/gate.json` for hook processes to read. */
export type GateConfig = z.output<typeof gateConfigSchema>;

/** One gate decision as the audit log keeps it, before its timestamp. */
export type AuditEntry = z.output<typeof auditEntrySchema>;

/** The JSON Claude Code passes a PreToolUse hook. */
export type HookInput = z.input<typeof hookInputSchema>;

/** A tool call's arguments, as the hook input carries them. */
export type ToolInput = Record<string, unknown>;

/** What an edit changes: replaced texts, a whole file, or one cell of a notebook. */
export type EditChange = z.output<typeof editChangeSchema>;

/** A split shell command: segments and separators, and the squashed segments alone. */
export interface SplitCommand {
  cmd: string;
  flat: string;
  parts: string[];
  segments: string[];
}

export interface ApprovalRequest {
  kind: string;
  summary: string;
  detail?: Record<string, unknown>;
  sessionId?: string;
  timeoutSec: number;
}

export interface ApprovalOutcome {
  approved: boolean;
  ref: string | null;
  /** The approval's state, or `unreachable` / `error` when the round trip failed. */
  state: string;
  decidedBy: string | null;
  detail?: string;
}

export interface GateResult {
  /** Null: no opinion (normal permission flow). */
  decision: 'allow' | 'deny' | 'ask' | null;
  reason: string;
  verdict: GateVerdict;
  approval?: ApprovalOutcome;
}

/** A gate result that made a decision, the only kind the audit log keeps. */
export type DecidedGateResult = GateResult & {
  decision: NonNullable<GateResult['decision']>;
};

export interface SignerServer extends AsyncDisposable {
  socket: string;
  close: () => Promise<void>;
}

export interface SignerStatus {
  socket: string;
  reachable: boolean;
  detail: string;
}

export interface SigningKey {
  keyFile: string;
  publicKey: string;
  created: boolean;
}

/** The Claude Code settings fragment that installs the gate as a PreToolUse hook. */
export interface ClaudeGateSettings {
  hooks: {
    PreToolUse: {
      matcher: string;
      hooks: {
        type: 'command';
        command: string;
        timeout: number;
        onFailure: 'block';
      }[];
    }[];
  };
}
