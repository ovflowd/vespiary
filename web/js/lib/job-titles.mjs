import { useEffect, useState } from 'preact/hooks';

import { api } from './api.mjs';
import { authState } from './session.mjs';

/** @import { AuthState } from '../types.d.ts' */
/** @typedef {Map<string, string>} Titles */

/** The most ids `GET /jobs` takes at once. */
const BATCH = 200;

const JOB_ID = /^j_[0-9a-hjkmnp-tv-z]{22}$/;

/** @type {WeakMap<AuthState, Map<string, Promise<string | undefined>>>} */
const cache = new WeakMap();

/** @type {{ id: string, resolve: (title: string | undefined) => void }[]} */
let waiting = [];

/** Look up the ids asked for since the last tick, a batch per request. */
const flush = async () => {
  const batch = waiting;
  waiting = [];
  for (let i = 0; i < batch.length; i += BATCH) {
    const part = batch.slice(i, i + BATCH);
    const ids = part.map(({ id }) => id).join(',');
    /** @type {any[]} */
    let jobs = [];
    try {
      const query = `view=summary&limit=${part.length}&ids=${ids}`;
      const found = await api.get(`/jobs?${query}`);
      jobs = found.jobs ?? [];
    } catch {
      // The view keeps its general name for these jobs.
    }
    const titles = new Map(jobs.map(job => [job.id, job.title]));
    for (const { id, resolve } of part) {
      resolve(titles.get(id));
    }
  }
};

/**
 * @param {string} id - Validated job id
 * @returns {Promise<string | undefined>} Its title, if this viewer may read it
 */
const request = id => {
  if (!waiting.length) {
    setTimeout(flush, 0);
  }
  return new Promise(resolve => {
    waiting.push({ id, resolve });
  });
};

/**
 * One lookup per job and viewer. A failed one is tried again by the next view
 * that asks.
 *
 * @param {AuthState} viewer - Signed-in session
 * @param {string} id - Validated job id
 * @returns {Promise<string | undefined>} The resolved job title, or undefined when the lookup cannot find one.
 */
const titleOf = async (viewer, id) => {
  const known = cache.get(viewer) ?? new Map();
  cache.set(viewer, known);
  const title = known.get(id) ?? request(id);
  known.set(id, title);
  const found = await title;
  if (!found) {
    known.delete(id);
  }
  return found;
};

/**
 * The titles of jobs named only by their id, through the same access check as
 * the job page. A job that is gone or hidden from the viewer has none.
 *
 * @param {(string | null | undefined)[]} ids - Job ids; anything else is
 * ignored
 * @returns {Titles} The titles found so far, by id
 */
export const useJobTitles = ids => {
  const wanted = [...new Set(ids)]
    .filter(id => typeof id === 'string' && JOB_ID.test(id))
    .toSorted()
    .join();
  const viewer = authState.value;
  const [titles, setTitles] = useState(/** @type {Titles} */ (new Map()));
  useEffect(() => {
    let mounted = true;
    /** @param {AuthState} reader - Whose access applies */
    const load = async reader => {
      const list = wanted.split(',');
      const found = await Promise.all(list.map(id => titleOf(reader, id)));
      if (mounted) {
        setTitles(
          new Map(
            list.flatMap((id, i) => {
              const title = found[i];
              return title ? [[id, title]] : [];
            })
          )
        );
      }
    };
    if (wanted && viewer) {
      void load(viewer);
    }
    return () => {
      mounted = false;
    };
  }, [wanted, viewer]);
  return titles;
};
