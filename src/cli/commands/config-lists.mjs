import { assertSection } from '#config/settings.mjs';
import { invalid } from '#core/errors.mjs';
import { sameJson } from '#core/same-json.mjs';
import { getAt, setAt } from '#core/value-path.mjs';

import { bind, clientOptions } from '../context.mjs';
import { coerceValue, schemaAt } from '../schema-values.mjs';
import { parsePath, resolvePath } from '../settings-path.mjs';
import { sectionSchema, updateSection } from '../settings.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/** @typedef {'add' | 'remove'} ListChange */

const LIST_COMMANDS = /** @type {const} */ ([
  [
    'add',
    'append values to a list setting (e.g. dashboard.origins https://hive.example.com)',
  ],
  ['remove', 'remove values from a list setting'],
]);

/**
 * The schema of a list setting's items.
 *
 * @param {any} node - The list setting's schema
 * @returns {any} The items' schema, if known
 */
const itemSchema = node =>
  node?.items ??
  node?.anyOf?.find((/** @type {any} */ branch) => branch.type === 'array')
    ?.items;

/**
 * The list after adding the new items or removing the given ones.
 *
 * @param {ListChange} change - Add or remove
 * @param {unknown[]} list - The current list
 * @param {unknown[]} items - The items
 * @returns {unknown[]} The new list
 */
const changedList = (change, list, items) =>
  change === 'add'
    ? [
        ...list,
        ...items.filter(
          item => !list.some(existing => sameJson(existing, item))
        ),
      ]
    : list.filter(existing => !items.some(item => sameJson(existing, item)));

/**
 * The handler of `config add` or `config remove`.
 *
 * @param {ListChange} change - Add or remove
 * @returns
 * {(ctx: CommandContext, pathText: string, values: string[]) => Promise<void>}
 * The handler
 */
const listHandler = change => async (ctx, pathText, values) => {
  const client = await ctx.client();
  const path = parsePath(pathText);
  const section = assertSection(String(path[0]));
  const schema = await sectionSchema(client, section);
  const node = schemaAt(schema, path.slice(1));
  const items = values.map(value => coerceValue(value, itemSchema(node)));
  const entry = await updateSection(client, section, draft => {
    const target = resolvePath(draft, path.slice(1));
    const list = getAt(draft, target);

    if (!Array.isArray(list)) {
      throw invalid(`${pathText} is not a list`);
    }

    setAt(draft, target, changedList(change, list, items));
  });
  const list = getAt(entry.value, resolvePath(entry.value, path.slice(1)));

  ctx.out.result({ path: pathText, value: list, version: entry.version }, () =>
    ctx.out.success(
      `${pathText} = ${JSON.stringify(list)} (version ${entry.version})`
    )
  );
};

/**
 * Registers `config add` and `config remove` for list settings.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} config - The `config` command
 * @returns {void}
 */
export const registerListCommands = (io, config) => {
  for (const [name, description] of LIST_COMMANDS) {
    const command = config
      .command(name)
      .argument('<path>', 'a list setting')
      .argument('<values...>', 'one or more items')
      .description(description);

    bind(io, clientOptions(command), listHandler(name));
  }
};
