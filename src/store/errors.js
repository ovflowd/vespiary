import { VespiaryError } from "../core/errors.js";

/**
 * A unique-key violation that a check-then-insert lost to a concurrent writer: a conflict, not an internal error.
 * @param {string} key  constraint or column list named by the driver
 * @param {unknown} cause
 */
export const duplicateKey = (key, cause) =>
  new VespiaryError("E_CONFLICT", `conflicts with an existing row (${key})`, { cause });
