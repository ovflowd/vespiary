import { isVespiaryError } from "../core/errors.js";

/** @import { Client } from './client.js' */
/** @import { Services } from '../services/index.js' */
/** @import { SeedServices } from '../config/seed.js' */

/**
 * @typedef {SeedServices & { settings: Pick<Services['settings'], 'get'> }} ApiServices
 */

/**
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T | null>}
 */
async function orNull(promise) {
  try {
    const value = await promise;
    return value;
  } catch (error) {
    if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return null;
    throw error;
  }
}

/**
 * The subset of `Services` that `applySeed` uses, implemented over the REST API. Lets `vespiary config import` and a
 * re-run of `vespiary init` go through a running daemon (whose settings cache would not see direct store writes).
 * @param {Client} client
 * @returns {ApiServices}
 */
export function createApiServices(client) {
  return {
    settings: {
      /** @param {string} section */
      async get(section) {
        const entry = await client.get(`/settings/${encodeURIComponent(section)}`);
        return entry.value;
      },
      /** @param {string} section */
      async isWritten(section) {
        const entry = await client.get(`/settings/${encodeURIComponent(section)}`);
        return entry.version > 0;
      },
      /** @param {string} section @param {unknown} patch */
      update: (section, patch) => client.patch(`/settings/${encodeURIComponent(section)}`, patch),
    },
    projects: {
      /** @param {string} name */
      find: (name) => orNull(client.get(`/projects/${encodeURIComponent(name)}`)),
      /** @param {unknown} input */
      create: (input) => client.post("/projects", input),
      /** @param {string} id @param {unknown} patch */
      update: (id, patch) => client.patch(`/projects/${encodeURIComponent(id)}`, patch),
    },
    people: {
      async list() {
        const body = await client.get("/people");
        return body.people;
      },
      /** @param {unknown} input */
      create: (input) => client.post("/people", input),
      /** @param {string} id @param {unknown} patch */
      update: (id, patch) => client.patch(`/people/${encodeURIComponent(id)}`, patch),
    },
    accounts: {
      async list() {
        const body = await client.get("/accounts");
        return body.accounts;
      },
      /** @param {unknown} input */
      create: (input) => client.post("/accounts", input),
      /** @param {string} id @param {unknown} patch */
      update: (id, patch) => client.patch(`/accounts/${encodeURIComponent(id)}`, patch),
    },
  };
}
