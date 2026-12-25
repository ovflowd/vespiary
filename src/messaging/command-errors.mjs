/** @import { CommandSpec } from './types.d.ts' */

/** A refusal or usage problem shown to the person as is. */
export class CommandError extends Error {}

/**
 * Why a person may not run a command.
 *
 * @param {string} name - The command, without the slash
 * @param {CommandSpec} spec - The command
 * @returns {string} The refusal
 */
export const refusalFor = (name, spec) =>
  spec.permission
    ? `\`/${name}\` needs the ${spec.permission} permission.`
    : `\`/${name}\` needs the ${(spec.roles ?? []).join(' or ')} role.`;
