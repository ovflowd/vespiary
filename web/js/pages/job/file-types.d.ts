/** One of the files a job can show in the dashboard. */
export type JobFile = 'output' | 'log' | 'setup';

export interface JobFileOptions {
  /** Job that owns the file. */
  jobId: string;
  /** Which job file to read. */
  kind: JobFile;
  /** Provider associated with the job, when known. */
  provider?: string;
  /** Whether to follow new output live. */
  active: boolean;
}

export interface FollowOptions {
  /** Job that owns the file. */
  jobId: string;
  /** Which job file to follow. */
  kind: JobFile;
  /** Receives text, its initial cursor and whether older text is unavailable. */
  onChunk: (chunk: string, next?: number, unavailable?: boolean) => void;
  /** Notifies when the stream opens or ends. */
  onStreaming: (streaming: boolean) => void;
  /** Called when the browser restores the page from its back/forward cache. */
  onResume: () => void;
}
