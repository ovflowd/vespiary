import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

import { api } from './api.mjs';
import { useResource } from './hooks.mjs';
import { isAdmin } from './rights.mjs';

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
    { intervalMs: admin ? TUNNEL_REFRESH_MS : undefined }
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

/** Read the shared snapshot for the Tunnel navigation link.
 * @param {string} path - Sidebar destination
 * @returns {{ state?: string, connected?: number, showZero?: boolean }} Badge details
 */
export const useTunnelBadge = path => {
  const tunnel = useContext(TunnelContext);
  if (path !== '/tunnel' || !tunnel) {
    return {};
  }
  return {
    state: tunnelState(tunnel.data, tunnel.error),
    connected: tunnel.data?.connected,
    showZero: tunnel.data?.transport === 'hub',
  };
};
