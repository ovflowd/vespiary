/** @import { BoundOperations } from '#services/types.d.ts' */

/**
 * Turns module-level operations `(deps, ...args)` into a service object by
 * binding their deps, so each operation stays a small documented function.
 *
 * @template D
 * @template {Record<string, (deps: D, ...args: any[]) => unknown>} O
 * @param {D} deps - What every operation needs
 * @param {O} operations - The operations, by method name
 * @returns {BoundOperations<O>} The service
 */
export const bindOperations = (deps, operations) =>
  /** @type {BoundOperations<O>} */ (
    Object.fromEntries(
      Object.entries(operations).map(([name, operation]) => [
        name,
        operation.bind(null, deps),
      ])
    )
  );
