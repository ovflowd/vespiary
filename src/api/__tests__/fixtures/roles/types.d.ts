/** The project an object a call is about belongs to. */
export type Place = 'alpha' | 'bravo';

/** The ids of what there is in one place, for a call to act on. */
export interface Things {
  job: string;
  approval: string;
  request: string;
  /** Made only for a call to a task. */
  task?: string;
  /** Made only for a call to a board. */
  board?: string;
  /** Made only for a call to a goal. */
  goal?: string;
}

/**
 * Who may call a route: its class, or the class with how to call it.
 *
 * A class is `public`, `none` (no person), `owner` (of Vespiary), or
 * permissions joined by `|`, `read` standing for any group, then `@P` when the
 * permission has to hold in the project of what the call is about, or `@S`
 * when it has to hold for every project.
 */
export type Route =
  | string
  | {
      needs: string;
      /** It answers 404 to whom it refuses, as `@P` always does. */
      hides?: true;
      /** Whom it lets in is not asked: the call would not end, or says 404. */
      refusedOnly?: true;
      path?: (place: Place, ids: Things) => string;
      body?: (place: Place, ids: Things) => unknown;
    };
