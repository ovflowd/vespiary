import type { KnownFailures } from '../../check-types.d.ts';
import type { retirements } from '../../lib/merge-reasons.mjs';
import type { Selection } from './selection.mjs';

/** Runs a queue command on the affected entries. */
export type MergeQueueAction = (
  action: string,
  items: any[],
  extra?: object
) => Promise<void>;

export interface TableProps {
  /** Queue lane and its full list of entries. */
  lane: any;
  /** Entries for the current queue tab. */
  entries: any[];
  /** Project the lane belongs to. */
  project: any;
  /** Query prefix for this lane's pagination. */
  prefix: string;
  /** Base branch of an entry targeted by a job link. */
  target: string | null;
  /** Whether to show retired work. */
  history?: boolean;
  /** Whether the table is fetching records. */
  loading?: boolean;
  /** Retirement information indexed by job. */
  records?: ReturnType<typeof retirements>;
  /** Whether the retirement audit has loaded. */
  recorded?: boolean;
  /** Executes a lane command. */
  run: MergeQueueAction;
}

export interface RowProps extends TableProps {
  /** Entry shown in this row. */
  e: any;
  /** Position among waiting entries, or -1 for other entries. */
  index: number;
  /** Number of waiting entries across pages. */
  count: number;
  /** All lane entries by job ID. */
  byId: Map<string, any>;
  /** Job ID being dragged within this lane. */
  drag: { current: string };
  /** Moves an entry to a position among waiting entries. */
  move: (id: string, index: number) => Promise<void>;
  /** What explains the failed checks of the entries on this page. */
  known?: KnownFailures | null;
  /** Selection for this lane. */
  selection: Selection;
  /** Eligible entries on the visible page. */
  order: string[];
}
