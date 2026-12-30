import { hasErrorCode } from '#core/errors.mjs';
import { settingsConnections, settingsTerms } from '#web/lib/terms.mjs';

import { enc } from './arguments.mjs';
import { challenged } from './terms.mjs';

/** @import { ApiServices, Client, InitInput } from './types.d.ts' */

/**
 * The value of a lookup, or null when the daemon answers 404.
 *
 * @template T
 * @param {Promise<T>} promise - The lookup
 * @returns {Promise<T | null>} The value, or null when it does not exist
 */
const orNull = async promise => {
  try {
    const value = await promise;

    return value;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * The settings part of `ApiServices`.
 *
 * @param {Client} client - The daemon
 * @returns {ApiServices['settings']} Reads and patches sections
 */
const settingsOver = client => ({
  /**
   * A section with its version.
   *
   * @param {string} section - The section name
   * @returns {Promise<any>} Its entry
   */
  entry: section => client.get(`/settings/${enc(section)}`),
  /**
   * The current value of a section.
   *
   * @param {string} section - The section name
   * @returns {Promise<any>} Its value
   */
  async get(section) {
    const entry = await client.get(`/settings/${enc(section)}`);

    return entry.value;
  },
  /**
   * Whether anyone wrote the section yet.
   *
   * @param {string} section - The section name
   * @returns {Promise<boolean>} True once it has a stored version
   */
  async isWritten(section) {
    const entry = await client.get(`/settings/${enc(section)}`);

    return entry.version > 0;
  },
  /**
   * Merge-patches a section.
   *
   * @param {string} section - The section name
   * @param {unknown} patch - The JSON merge patch
   * @returns {Promise<any>} The stored section
   */
  update: (section, patch) => client.patch(`/settings/${enc(section)}`, patch),
  /**
   * Writes a batch of merge patches.
   * @param {Record<string, unknown>} patches - Patches by section
   * @returns {ReturnType<Client['patch']>} Stored settings entries.
   */
  updateMany: patches => client.patch('/settings', patches),
});

/**
 * A REST collection (`/people`, `/accounts`) as `list`, `create` and `update`.
 *
 * @param {Client} client - The daemon
 * @param {'people' | 'accounts'} collection - The collection name
 * @returns
 * {{ list: () => Promise<any[]>, create: (input: unknown) => Promise<any>, update: (id: string, patch: unknown) => Promise<any> }}
 * The collection's operations
 */
const collectionOver = (client, collection) => ({
  /**
   * Every item of the collection.
   *
   * @returns {Promise<any[]>} The items
   */
  async list() {
    const body = await client.get(`/${collection}`);

    return body[collection];
  },
  /**
   * Creates an item through `POST /<collection>`.
   *
   * @param {unknown} input - The new item
   * @returns {Promise<any>} The stored item
   */
  create: input => client.post(`/${collection}`, input),
  /**
   * Changes an item through `PATCH /<collection>/<id>`.
   *
   * @param {string} id - The item's id
   * @param {unknown} patch - The changes
   * @returns {Promise<any>} The stored item
   */
  update: (id, patch) => client.patch(`/${collection}/${enc(id)}`, patch),
});

/**
 * The project operations used when applying a seed.
 *
 * @param {Client} client - The daemon
 * @returns {ApiServices['projects']} Project lookups and writes
 */
const projectsOver = client => ({
  /**
   * A project by name.
   *
   * @param {string} name - The project name
   * @returns {Promise<any>} The project, or null
   */
  find: name => orNull(client.get(`/projects/${enc(name)}`)),
  /**
   * Creates a project through `POST /projects`.
   *
   * @param {unknown} input - The new project
   * @param {boolean} [restoreLegacyCi] - Preserve legacy CI while restoring a seed
   * @returns {Promise<any>} The stored project
   */
  create: (input, restoreLegacyCi) =>
    client.post('/projects', input, { query: { restoreLegacyCi } }),
  /**
   * Changes a project through `PATCH /projects/<id>`.
   *
   * @param {string} id - The project's id or name
   * @param {unknown} patch - The changes
   * @param {Parameters<ApiServices['projects']['update']>[2]} [options] - Expected revision and seed restore mode
   * @returns {Promise<any>} The stored project
   */
  update: (id, patch, options = {}) => {
    const { revision, restoreLegacyCi } =
      typeof options === 'number' ? { revision: options } : options;
    return client.patch(`/projects/${enc(id)}`, patch, {
      query: { restoreLegacyCi },
      headers:
        revision === undefined ? undefined : { 'If-Match': String(revision) },
    });
  },
});

/**
 * The subset of `Services` that `applySeed` uses, implemented over the REST
 * API. Lets `vespiary config import` and a re-run of `vespiary init` go
 * through a running daemon, whose settings cache would not see direct store
 * writes.
 *
 * @param {Client} client - The daemon
 * @param {InitInput['reviews']} [reviewed] - Kinds acknowledged by the installer
 * @returns {ApiServices} The services
 */
export const createApiServices = (client, reviewed = new Map()) => ({
  settings: settingsOver({
    ...client,
    /**
     * @param {string} path - API path
     * @param {unknown} body - Input
     * @param {any} options - Request options
     * @returns {ReturnType<Client['patch']>} Daemon response to the patch with any reviewed terms attached.
     */
    patch: async (path, body, options) => {
      const entries = settingsConnections(
        path === '/settings' ? body : { [path.split('/').at(-1) ?? '']: body }
      );
      const reviews = new Map();
      for (const { kind } of entries) {
        const receipt = reviewed.get(kind);
        if (receipt && !reviews.has(kind)) {
          const consent = await challenged(client, kind, receipt);
          reviews.set(kind, consent);
        }
      }
      const accepted = settingsTerms(reviews);
      return client.patch(
        path,
        accepted ? { .../** @type {object} */ (body), ...accepted } : body,
        options
      );
    },
  }),
  projects: projectsOver(client),
  people: collectionOver(client, 'people'),
  accounts: collectionOver(
    {
      ...client,
      /**
       * @param {string} path - API path
       * @param {unknown} body - Input
       * @param {any} options - Request options
       * @returns {ReturnType<Client['post']>} Daemon response for the new account.
       */
      post: async (path, body, options) => {
        const kind = /** @type {any} */ (body).provider;
        const review = reviewed.get(kind);
        if (!review) {
          return client.post(path, body, options);
        }
        const consent = await challenged(client, kind, review);
        return client.post(
          path,
          {
            .../** @type {object} */ (body),
            ...consent,
          },
          options
        );
      },
    },
    'accounts'
  ),
});
