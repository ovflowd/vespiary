import type { Logger } from 'pino';

/** Where a job's usage goes. */
export interface UsageRecorder {
  /** `later`: a live reading, which may wait and go with others. */
  record(input: any, options?: { later?: boolean }): Promise<string | null>;
  /** Sends what waits, where records are collected. */
  flush?(): Promise<void>;
}

/** One message of usage and samples, saved once however often it arrives. */
export interface RecordMessage {
  /** Another for every start of the sending daemon. */
  start: string;
  /** Rises by one with each batch of a start. */
  seq: number;
  /** The sender's clock as it sent, to tell each record's age. */
  sentAt: number;
  usage: Record<string, unknown>[];
  samples: Record<string, unknown>[];
}

export interface WaitingBatch {
  seq: number;
  /** By job and attempt. */
  usage: Map<string, Record<string, unknown>>;
  samples: Record<string, unknown>[];
  failures: number;
}

export interface RecordBatchOptions {
  send: (message: RecordMessage) => Promise<unknown>;
  /** One record at once, as without batches. */
  direct: {
    usage: (input: any) => Promise<string>;
    samples: (input: any) => Promise<string>;
  };
  /** Whether the receiver takes batches. */
  supported?: () => boolean;
  now?: () => number;
  /** Records one batch holds at most. */
  limit?: number;
}

export interface RecordBatchState extends Required<RecordBatchOptions> {
  id: string;
  /** Only an attempt's last reading counts, as each one holds all of it. */
  usage: Map<string, Record<string, unknown>>;
  samples: Record<string, unknown>[];
  /** A batch keeps its number and records until the receiver has it. */
  waiting: WaitingBatch | null;
  seq: number;
  timer: NodeJS.Timeout | undefined;
  log: Logger | undefined;
  running: Promise<void>;
  queued: Promise<void> | null;
}

export interface RecordBatch {
  usage: UsageRecorder;
  /** Answers with no id while the record waits. */
  samples: { record(input: any): Promise<string | null> };
  flush(): Promise<void>;
  start(log?: Logger): void;
  stop(): Promise<void>;
}
