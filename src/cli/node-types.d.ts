import type { CommandResult } from '#core/types.d.ts';

/** A machine that `nodes add --ssh` sets up, over one SSH connection. */
export interface Machine {
  /** What the user gave `--ssh`. */
  host: string;
  /** Runs a command there, with what it reads on standard input. */
  run(command: string, input?: string | Uint8Array): Promise<CommandResult>;
  /**
   * Takes back what a step did there. It runs after Ctrl-C too, and does not
   * fail: something else already did.
   */
  undo(command: string): Promise<void>;
  /** Ends the connection. */
  close(): Promise<void>;
}

/** What a machine says about itself before `nodes add --ssh` changes it. */
export interface NodeProbe {
  platform: string;
  node: string;
  npm: boolean;
  git: boolean;
  /** Who the SSH session is, and the daemon will run as. */
  user: string;
  /** Whether that user has a systemd service manager. */
  userServices: boolean;
  /** Whether the script of `nodes add --script` set the machine up. */
  prepared: boolean;
  /** Whether vespiary.service is there for the whole system. */
  systemService: boolean;
  /** Whether the user's services outlive their sessions. */
  linger: boolean;
  /** Where Vespiary keeps its data there, or would. */
  home: string;
  /** Whether that folder has a Vespiary's files. */
  installed: boolean;
  /** The primary in its config.yaml, when it is a node by that. */
  primaryUrl: string | null;
  /** Whether its token is in the `node-token` file there, as `init` puts it. */
  hasToken: boolean;
  /** Empty when it has none. */
  nodeId: string;
  /** The node id of the primary with an SSH connection to it, or empty. */
  forwardPrimary: string;
  /** The ed25519 key of its sshd, empty when there is none. */
  hostKey: string;
  /** Whether Ubuntu keeps Codex's sandbox from starting there. */
  codexBlocked: boolean;
}

/** A primary to ask from the machine. */
export interface ProbeQuestion {
  url: string;
  token?: string;
  /** The file with the machine's own token, instead of `token`. */
  tokenFile?: string;
}

/** How a primary answered the machine: a status, or why there was none. */
export interface ProbeAnswer {
  status?: number;
  /** The node id of what answered. */
  nodeId?: string;
  error?: string;
}
