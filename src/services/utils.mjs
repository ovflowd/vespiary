export { bindOperations } from '#core/operations.mjs';
export { parseInput } from '#core/validation.mjs';
export {
  fromFlag,
  fromJson,
  num,
  toBuffer,
  toFlag,
  toJson,
} from '#store/columns.mjs';
export {
  assignments,
  forUpdate,
  inProjects,
  sqlList,
  textSearch,
  whereClause,
} from '#store/sql.mjs';

export { idCursor, prioritySchema } from './input-schemas.mjs';
export { jobInProjects, jobSearch } from './job-search.mjs';
export { clampLimit } from './pagination.mjs';

/** Escapes literal text for a SQL LIKE clause that uses backslash as its escape.
 * @param {string} text - Literal text to match
 */
export const escapeLike = text => text.replaceAll(/[\\%_]/g, '\\$&');
