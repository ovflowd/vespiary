// A trimmed live window may have no server cursor before the discarded rows.
export const REPLAY = '@start';

/**
 * Walk overlapping pages without changing the displayed list until new rows arrive.
 * @template {{id:string|number}} T
 * @param {string} cursor - Continuation or replay marker
 * @param {AbortSignal} signal - Request lifetime
 * @param {(cursor:string,signal:AbortSignal)=>Promise<{items:T[],next:string|null}>} read - Same filtered query
 * @param {Set<string|number>} seen - Loaded ids
 * @returns First unseen rows and the server's next cursor
 */
export const readMore = async (cursor, signal, read, seen) => {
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
    const ids = new Set();
    const items = page.items.filter(({ id }) => {
      if (seen.has(id) || ids.has(id)) {
        return false;
      }
      ids.add(id);
      return true;
    });
    if (items.length || !page.next) {
      return { items, next: page.next };
    }
    before = page.next;
  }
};

/** Signals that the manual retry must start with a fresh query. */
export class RecoveryError extends Error {}

/**
 * Retry only rejected continuations, leaving ordinary failures to the caller.
 * @param {string} cursor - Current position
 * @param {AbortSignal} signal - Request lifetime
 * @param {(cursor:string,signal:AbortSignal)=>Promise<number>} append - Append unseen rows
 * @returns Number added
 */
export const recoverPage = async (cursor, signal, append) => {
  if (cursor !== REPLAY) {
    try {
      const count = await append(cursor, signal);
      return count;
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'E_INVALID_CONTINUATION'
      )) {
        throw error;
      }
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try {
      const count = await append('', signal);
      return count;
    } catch (error) {
      if (attempt) {
        throw new RecoveryError('Could not reload list', { cause: error });
      }
    }
  }
  return 0;
};
