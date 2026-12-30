import { assertMayIn, holdsEverywhere, isPerson } from '#api/auth/rights.mjs';
import { visibleProject } from '#api/auth/scope/visibility.mjs';
import { confirmedChange } from '#api/routes/projects.mjs';
import { confirmedWrite } from '#api/routes/settings.mjs';
import { forbidden } from '#core/errors.mjs';

/** @import { ToolCall } from '../types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/**
 * Check the target before showing a preview or requesting confirmation.
 * @param {ToolCall} call - Caller
 * @param {string|undefined} name - Project, or global defaults
 * @param {boolean} write - Whether the call changes settings
 * @returns {Promise<Project|undefined>} The project, when named
 */
export const settingsProject = async ({ services, auth }, name, write) => {
  if (name) {
    const project = await visibleProject(services, auth, name);
    if (write) {
      assertMayIn(auth, 'manage', project);
    }
    return project;
  }
  if (write && isPerson(auth) && !holdsEverywhere(auth, 'manage')) {
    throw forbidden('Only managers of every project can change defaults');
  }
  return undefined;
};

/** @param {ToolCall} call - Caller
 * @returns {ReturnType<typeof confirmedWrite>} The HTTP settings check */
export const confirmedSettings = call => confirmedWrite(call.ctx, call);

/** @param {ToolCall} call - Caller
 * @returns {ReturnType<typeof confirmedChange>} The HTTP project check */
export const confirmedProject = call => confirmedChange(call.ctx, call.auth);
