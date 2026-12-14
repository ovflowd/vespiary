/** @import { Services } from '#services/types.d.ts' */
/** @import { ScopedKv } from './types.d.ts' */

/**
 * A view of the shared kv store limited to one namespace, encrypted at rest:
 * what each channel's adapter gets for itself.
 *
 * @param {Services['kv']} kv - The shared kv store
 * @param {string} namespace - The namespace
 * @returns {ScopedKv} The scoped store
 */
export const createScopedKv = (kv, namespace) => ({
  /**
   * Reads a value of this namespace, decrypting it.
   *
   * @param {string} key - The key
   * @returns {Promise<any>} The value, or undefined
   */
  get: key => kv.get(namespace, key),

  /**
   * Writes a value, encrypted.
   *
   * @param {string} key - The key
   * @param {unknown} value - The value
   * @returns {Promise<void>}
   */
  set: (key, value) => kv.set(namespace, key, value, { encrypt: true }),

  /**
   * Deletes a value of this namespace.
   *
   * @param {string} key - The key
   * @returns {Promise<boolean>} True when it existed
   */
  delete: key => kv.delete(namespace, key),

  /**
   * The keys stored in this namespace.
   *
   * @returns {Promise<string[]>} Every key in the namespace
   */
  keys: () => kv.keys(namespace),

  /**
   * Deletes every value.
   *
   * @returns {Promise<number>} How many were deleted
   */
  clear: () => kv.clear(namespace),
});
