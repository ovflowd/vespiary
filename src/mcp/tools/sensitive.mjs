import { assertConfirmed } from '#access/sensitive.mjs';
import { projectAction, settingsAction } from '#api/sensitive-words.mjs';

/** @import { Project, SettingsChange } from '#services/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/**
 * The check inside a write of settings by a tool. A full-power token passes,
 * and so does the CLI on the server. A browser's session reaches the tools
 * too, and must not get around the passkey the dashboard asks for.
 *
 * @param {ToolCall} call - The caller
 * @returns {(changes: SettingsChange[]) => Promise<void>} The check
 */
export const confirmedSettings = call => changes =>
  assertConfirmed(call.ctx, call.auth, settingsAction(changes));

/**
 * The same check inside a write of a project.
 *
 * @param {ToolCall} call - The caller
 * @returns {(project: Project, changes: Record<string, unknown>) => Promise<void>}
 * The check
 */
export const confirmedProject = call => (project, changes) =>
  assertConfirmed(call.ctx, call.auth, projectAction(project, changes));
