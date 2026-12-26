// A trimmed live window may have no server cursor before the discarded rows.
export const REPLAY = '@start';

export const PAGE_BUDGET = 10;
const PAGE_DELAY = 150;

/** Counts requests across retries, overlapping pages and observer callbacks. */
export class PageBudget {
  /** @param {number} [used] - Requests already made for the initial page */
  constructor(used = 0) {
    this.used = used;
    this.errors = 0;
    this.empty = 0;
  }

  /** @returns {boolean} Whether another request requires user input */
  get full() {
    return this.used >= PAGE_BUDGET;
  }

  /** @param {AbortSignal} signal - Stop before issuing a stale request */
  async take(signal) {
    signal.throwIfAborted();
    if (this.used) {
      await new Promise(resolve =>
        setTimeout(resolve, PAGE_DELAY * 2 ** this.errors)
      );
      signal.throwIfAborted();
    }
    this.used++;
  }
}

/**
 * Walk overlapping pages without changing the displayed list until new rows arrive.
 * @template {{id:string|number}} T
 * @param {string} cursor - Continuation or replay marker
 * @param {AbortSignal} signal - Request lifetime
 * @param {(cursor:string,signal:AbortSignal)=>Promise<{items:T[],next:string|null,total?:number,waiting?:number}>} read - Same filtered query
 * @param {Set<string|number>|{seen:Set<string|number>,budget:PageBudget}} state - Loaded ids and optional shared request budget
 * @returns {Promise<{ next: string | null; total?: number; waiting?: number; items: T[]; }>} First unseen rows and the server's next cursor
 */
export const readMore = async (cursor, signal, read, state) => {
  const { seen, budget } =
    state instanceof Set ? { seen: state, budget: new PageBudget(1) } : state;
  let before = cursor === REPLAY ? '' : cursor;
  const visited = new Set();
  for (;;) {
    signal.throwIfAborted();
    if (visited.has(before)) {
      throw new Error('Repeated continuation');
    }
    visited.add(before);
    const page = await read(before, signal);
    signal.throwIfAborted();
    budget.errors = 0;
    const ids = new Set();
    const items = page.items.filter(({ id }) => {
      if (seen.has(id) || ids.has(id)) {
        return false;
      }
      ids.add(id);
      return true;
    });
    budget.empty = items.length ? 0 : budget.empty + 1;
    if (items.length || !page.next || budget.full) {
      return { ...page, items };
    }
    before = page.next;
    await budget.take(signal);
  }
};

/** Signals that the manual retry must start with a fresh query. */
export class RecoveryError extends Error {}

/**
 * Retry only rejected continuations, leaving ordinary failures to the caller.
 * @param {string} cursor - Current position
 * @param {AbortSignal} signal - Request lifetime
 * @param {(cursor:string,signal:AbortSignal,budget:PageBudget)=>Promise<number>} append - Append unseen rows
 * @param {PageBudget} [budget] - Shared across all recovery attempts
 * @returns {Promise<number>} Number added
 */
export const recoverPage = async (
  cursor,
  signal,
  append,
  budget = new PageBudget()
) => {
  let replay = cursor === REPLAY;
  let retries = 0;
  for (;;) {
    await budget.take(signal);
    try {
      const count = await append(replay ? '' : cursor, signal, budget);
      return count;
    } catch (error) {
      budget.errors++;
      if (
        !replay &&
        !(
          error instanceof Error &&
          'code' in error &&
          error.code === 'E_INVALID_CONTINUATION'
        )
      ) {
        throw error;
      }
      if (budget.full || (replay && ++retries >= 2)) {
        throw new RecoveryError('Could not reload list', { cause: error });
      }
      replay = true;
    }
  }
};

/**
 * Whether a list has, or had, more than its first page. One that was complete
 * from the start needs no footer that says so.
 *
 * @param {{ items: any[], paging: { next: string|null, failed: boolean } }} list - Loaded list
 * @param {number} size - How many rows its first page holds
 * @returns {boolean} Whether to show where it ends
 */
export const morePages = ({ items, paging }, size) =>
  Boolean(paging.next || paging.failed) || items.length > size;
