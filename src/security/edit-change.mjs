import { z } from 'zod';

import { visibleText } from '#web/lib/visible-text.mjs';

import { maskEditText } from './edit-mask.mjs';

/** @import { EditChange, ToolInput } from './types.d.ts' */

/** A text that another one replaces, once or everywhere in the file. */
const replacement = z.strictObject({
  before: z.string(),
  after: z.string(),
  everywhere: z.literal(true).optional(),
});

/** What a file holds afterwards, all of it. */
const wholeFile = z.strictObject({ content: z.string() });

/** One cell of a notebook. A new one goes behind `cell`, or first without. */
const notebookCell = z
  .strictObject({
    mode: z.enum(['replace', 'insert', 'delete']),
    cell: z.string().optional(),
    type: z.enum(['code', 'markdown']).optional(),
    source: z.string().optional(),
  })
  .refine(({ mode, cell }) => mode === 'insert' || cell !== undefined)
  .refine(({ mode, source }) => mode === 'delete' || source !== undefined);

/** What an edit changes, as an approval's `detail.change` holds it. */
export const editChangeSchema = z
  .array(z.union([replacement, wholeFile, notebookCell]))
  .min(1);

const replaced = {
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
};

/**
 * @param {{ old_string: string, new_string: string, replace_all?: boolean }} edit - One edit of a tool
 * @returns {EditChange[number]} What it changes
 */
const toReplacement = edit => ({
  before: edit.old_string,
  after: edit.new_string,
  ...(edit.replace_all && { everywhere: /** @type {const} */ (true) }),
});

/**
 * What each edit tool takes, and nothing else: an argument not listed here
 * could change something that the approval does not show.
 *
 * @type {Record<string, z.ZodType<EditChange>>}
 */
const CALLS = {
  Edit: z
    .strictObject({ file_path: z.string(), ...replaced })
    .transform(input => [toReplacement(input)]),
  MultiEdit: z
    .strictObject({
      file_path: z.string(),
      edits: z.array(z.strictObject(replaced)).min(1),
    })
    .transform(({ edits }) => edits.map(toReplacement)),
  Write: z
    .strictObject({ file_path: z.string(), content: z.string() })
    .transform(({ content }) => [{ content }]),
  NotebookEdit: z
    .strictObject({
      notebook_path: z.string(),
      new_source: z.string().optional(),
      cell_id: z.string().optional(),
      cell_type: z.enum(['code', 'markdown']).optional(),
      edit_mode: z.enum(['replace', 'insert', 'delete']).default('replace'),
    })
    // The tool ignores the source and the type of a cell it deletes.
    .transform(input => [
      {
        mode: input.edit_mode,
        ...(input.cell_id !== undefined && { cell: input.cell_id }),
        ...(input.edit_mode !== 'delete' && {
          ...(input.cell_type && { type: input.cell_type }),
          source: input.new_source,
        }),
      },
    ])
    .refine(change => editChangeSchema.safeParse(change).success),
};

/**
 * What a call of an edit tool changes in the file, from its arguments alone.
 *
 * @param {string} tool - The tool's name
 * @param {ToolInput} input - Its arguments
 * @returns {EditChange | null} The change, or null when it cannot be shown: a
 * tool or an argument not known here, or a text that is missing
 */
export const editChange = (tool, input) => {
  const schema = Object.hasOwn(CALLS, tool) ? CALLS[tool] : undefined;

  return schema?.safeParse(input).data ?? null;
};

/**
 * @param {EditChange} change - A change
 * @param {(text: string) => string} show - Rewrites one text
 * @returns {EditChange} The change with each of its texts rewritten
 */
const mapTexts = (change, show) =>
  /** @type {EditChange} */ (
    change.map(piece =>
      Object.fromEntries(
        Object.entries(piece).map(([key, value]) => [
          key,
          typeof value === 'string' ? show(value) : value,
        ])
      )
    )
  );

/**
 * A change as an approver sees it: line breaks stay, and � stands for each
 * character that nobody could see. Windows line endings stay too, for the
 * dashboard to name them: an edit can change nothing else.
 *
 * @param {EditChange} change - The change
 * @returns {EditChange} The displayed change
 */
export const displayChange = change =>
  mapTexts(change, text => text.split('\r\n').map(visibleText).join('\r\n'));

/**
 * A change without what looks like a secret. One that differs from the change
 * itself would hide a part of it.
 *
 * @param {EditChange} change - The change
 * @returns {EditChange} The masked change
 */
export const maskChange = change => mapTexts(change, maskEditText);

/**
 * How long a change is as an approval stores it, so that many short pieces
 * count too.
 *
 * @param {EditChange} change - The change
 * @returns {number} Characters of its JSON
 */
export const changeSize = change => JSON.stringify(change).length;

/** How much of a masked change the agent is shown around the place. */
const AROUND = 100;

/**
 * Where masking took something out of a change, for the agent that has to
 * leave it out.
 *
 * @param {EditChange} change - The change
 * @param {EditChange} masked - The same after `maskChange`
 * @returns {string} The masked text around the first such place
 */
export const maskedPart = (change, masked) => {
  const seen = masked.flatMap(piece => Object.values(piece).map(String));

  for (const [index, text] of change
    .flatMap(piece => Object.values(piece).map(String))
    .entries()) {
    const shown = seen[index] ?? '';

    if (shown !== text) {
      let at = 0;

      while (shown[at] === text[at]) {
        at += 1;
      }

      return shown.slice(Math.max(0, at - AROUND), at + AROUND);
    }
  }

  return '';
};
