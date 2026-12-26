import { api } from './api.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Resource } from '../types.d.ts' */

/**
 * Every project the caller may see, kept fresh: changes come by themselves,
 * only the count of known failing checks and the last CI runs have no signal.
 *
 * @param {boolean} [wanted] - Whether to load them, for a place that does not
 * always name one
 * @returns {Resource<any> & { replace: (projects: any) => void }} The
 * projects, with a way to adopt the answer of a write
 */
export const useProjects = (wanted = true) =>
  useResource(
    signal =>
      wanted ? api.get('/projects', { signal }) : Promise.resolve(null),
    [wanted],
    { events: ['changed.project', 'ci.updated'], intervalMs: 60_000 }
  );

/**
 * Every account, kept fresh: changes come by themselves, only a limit that
 * resets while the page is open has no signal.
 *
 * @returns {Resource<any>} The accounts
 */
export const useAccounts = () =>
  useResource(signal => api.get('/accounts', { signal }), [], {
    events: ['changed.account'],
    intervalMs: 60_000,
  });

/**
 * The usage limits of every account as last reported, kept fresh.
 *
 * @returns {Resource<any>} The limits
 */
export const useLimits = () =>
  useResource(signal => api.get('/usage/limits', { signal }), [], {
    events: ['changed.account'],
    intervalMs: 60_000,
  });

/**
 * What every node can update and its pending update, kept fresh.
 *
 * @returns {Resource<any>} The nodes
 */
export const useUpdates = () =>
  useResource(signal => api.get('/updates', { signal }), [], {
    events: ['changed.updates', 'node.*'],
    intervalMs: 60_000,
  });

/**
 * The MCP servers, the skills and their hubs, kept fresh: changes and
 * approvals come by themselves, only the tools a job used have no signal.
 *
 * @param {boolean} [wanted] - Whether to load them, which only owners may
 * @returns {Resource<any>} The catalog
 */
export const useCatalog = (wanted = true) =>
  useResource(
    signal =>
      wanted ? api.get('/mcp-servers', { signal }) : Promise.resolve({}),
    [wanted],
    { events: ['changed.catalog', 'approval.decided'], intervalMs: 60_000 }
  );

/** Events after which another set of nodes can be asked for its models. */
const NODE_EVENTS = ['node.joined', 'node.left', 'node.tunnel'];

/**
 * The local models of every node, kept fresh: one pulled or removed on the node
 * itself, without Vespiary, has no signal.
 *
 * @returns {Resource<any>} The nodes
 */
export const useModels = () =>
  useResource(signal => api.get('/models', { signal }), [], {
    events: ['changed.models', ...NODE_EVENTS],
    intervalMs: 60_000,
  });

/**
 * The library of models to pull, and which nodes each one fits.
 *
 * @param {boolean} [wanted] - Whether to load it
 * @returns {Resource<any>} The library
 */
export const useModelLibrary = (wanted = true) =>
  useResource(
    signal =>
      wanted ? api.get('/models/catalogue', { signal }) : Promise.resolve({}),
    [wanted],
    { events: ['changed.catalog', ...NODE_EVENTS] }
  );
