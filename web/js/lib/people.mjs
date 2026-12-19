import { useEffect, useState } from 'preact/hooks';

import { api } from './api.mjs';
import { pageAllowed } from './rights.mjs';
import { authState } from './session.mjs';

/** @import { AuthState } from '../types.d.ts' */
/** @typedef {{id:string, name:string, roles:string[]}} Person */
/** @typedef {Map<string, Person>} Directory */

/** Load only the fields needed to identify people in the dashboard.
 * @param {AbortSignal} signal - Cancel when the last consumer leaves
 * @returns {Promise<Directory>} Current people by id
 */
const loadPeople = async signal => {
  const { people } = await api.get('/people', { signal });
  const result = new Map();
  for (const { id, name, roles } of people) {
    if (typeof id === 'string' && name && Array.isArray(roles)) {
      result.set(id, { id, name, roles });
    }
  }
  return result;
};

/** @type {WeakMap<AuthState, {users:number, controller:AbortController, data:Promise<Directory>}>} */
const active = new WeakMap();

/**
 * Share a single lookup across visible rows, scoped to the viewer. A failed
 * lookup leaves the original labels in place.
 * @param {boolean} needed - Whether this view references any people
 * @returns {Directory|undefined} Current people for a permitted viewer
 */
export const usePeople = needed => {
  const viewer = needed && pageAllowed('/people') ? authState.value : null;
  const [loaded, setLoaded] = useState(
    /** @type {{viewer:AuthState, people:Directory}|undefined} */ (undefined)
  );
  useEffect(() => {
    if (!viewer) {
      return undefined;
    }
    let entry = active.get(viewer);
    if (!entry) {
      const controller = new AbortController();
      entry = { users: 0, controller, data: loadPeople(controller.signal) };
      active.set(viewer, entry);
    }
    entry.users++;
    let mounted = true;
    const data = entry.data;
    /** Ignore a stale response after sign-out or navigation. */
    const update = async () => {
      const people = await data.catch(() => null);
      if (mounted && people) {
        setLoaded({ viewer, people });
      }
    };
    void update();
    return () => {
      mounted = false;
      if (--entry.users === 0) {
        entry.controller.abort();
        active.delete(viewer);
      }
    };
  }, [viewer]);
  return loaded?.viewer === viewer ? loaded.people : undefined;
};
