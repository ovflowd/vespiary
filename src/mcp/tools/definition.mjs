/** @import { z } from 'zod' */
/** @import { ToolDefinition, TypedToolDefinition } from '../types.d.ts' */

/**
 * Types a tool's `run` arguments by its input schema.
 *
 * @template {z.ZodObject} S
 * @param {TypedToolDefinition<S>} definition - The tool
 * @returns {ToolDefinition} The same tool
 */
export const defineTool = definition => definition;
