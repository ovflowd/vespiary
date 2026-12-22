/** Why the dashboard chat has no answer yet. */
export type ChatWaitCause =
  | 'stopped'
  | 'login'
  | 'setup'
  | 'failed'
  | 'prompt'
  | 'limit'
  | 'stale'
  | 'busy'
  | 'owner';

/** The answer a person's dashboard chat still waits for. */
export interface ChatWait {
  requestId: string;
  /** When the person sent the message. */
  since: number;
  /** Whether the orchestrator got the message, not just Vespiary. */
  delivered: boolean;
  /** Null while the answer is not late. */
  cause: ChatWaitCause | null;
}
