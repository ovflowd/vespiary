import { actorText } from '#web/lib/actors.mjs';

/**
 * Who an actor is, in a sentence Vespiary stores or sends. Never put the
 * recorded `token:<label>` in one: masking takes it for a secret and hides
 * what follows.
 *
 * @param {string | null | undefined} actor - e.g. `token:job j_1`
 * @returns {string} e.g. `the orchestrator`, `job 4f7k2m`
 */
export const actorName = actor => actorText(actor, id => `job ${id.slice(-6)}`);

/**
 * Words what masking left of an actor in a sentence, such as one stored before
 * sentences named their actors.
 *
 * @param {string} text - Masked text
 * @returns {string} e.g. `asked over MCP by a token`
 */
export const nameMasked = text =>
  text.replaceAll(/\bby token=\[redacted\]/g, 'by a token');
