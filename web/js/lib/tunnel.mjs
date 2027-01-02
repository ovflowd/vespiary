import { createContext } from 'preact';

import { api } from './api.mjs';
import { isAdmin } from './rights.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Resource } from '../types.d.ts' */

export const TunnelContext = createContext(
  /** @type {Resource<any>|null} */ (null)
);
export const TUNNEL_REFRESH_MS = 15000;

/** Share the owner's snapshot across the sidebar and both cluster pages.
 * @returns {Resource<any>} Local tunnel status
 */
export const useTunnel = () => {
  const admin = isAdmin();
  return useResource(
    signal =>
      admin ? api.get('/cluster/tunnel', { signal }) : Promise.resolve(null),
    [admin],
    {
      events: ['node.tunnel', 'node.left', 'node.joined'],
      intervalMs: admin ? TUNNEL_REFRESH_MS : undefined,
    }
  );
};

/** Ignore sleeping nodes and satellites never seen by this listener.
 * @param {any} view - Local tunnel snapshot
 * @param {Error|null} [error] - Last refresh failure
 * @returns {'idle'|'listening'|'degraded'} Sidebar state
 */
export const tunnelState = (view, error) => {
  if (
    error ||
    view?.traffic?.hour?.errors ||
    view?.satellites?.some(
      (/** @type {any} */ node) =>
        node.state === 'reconnecting' ||
        (node.state === 'down' && node.version && node.health !== 'asleep')
    )
  ) {
    return 'degraded';
  }
  return view?.listening ? 'listening' : 'idle';
};

/** Give the connected count only while the tunnel snapshot is current.
 * @param {{ connected?: number } | null} [view] - Local tunnel snapshot
 * @param {Error | null} [error] - Last refresh failure
 * @returns {number | null} The current count, if known
 */
export const tunnelConnectedCount = (view, error) => {
  const count = view?.connected;
  return !error && typeof count === 'number' && Number.isInteger(count)
    ? count
    : null;
};
