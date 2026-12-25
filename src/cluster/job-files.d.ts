export type JobFileKind = 'output' | 'log' | 'setup';

export interface JobFileSource {
  /** The satellite the file is read from, null for this node. */
  remote: string | null;
  tail(
    lines: number,
    follow?: boolean,
    before?: number,
    /** Read less than the usual cap. A satellite's own is lower already. */
    maxBytes?: number
  ): Promise<{
    text: string;
    size?: number;
    olderUnavailable?: boolean;
    next?: number;
  }>;
  from(
    offset: number,
    final?: boolean
  ): Promise<{ text: string; offset?: number }>;
}
