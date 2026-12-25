/** @import { z } from 'zod' */
/** @import { ToolCall, ToolDefinition, ToolResult } from '../types.d.ts' */

/**
 * Types a tool's `run` arguments by its input schema.
 *
 * @template {z.ZodObject} S
 * @param
 * {Omit<ToolDefinition, 'input' | 'run'> & { input: S, run: (args: z.output<S>, call: ToolCall) => Promise<ToolResult> }}
 * definition - The tool
 * @returns {ToolDefinition} The same tool
 */
export const defineTool = definition => definition;
