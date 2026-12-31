import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { applySeed } from '#config/seed.mjs';
import { assertSection, SETTINGS_SECTIONS } from '#config/settings.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { deleteAt, getAt, setAt } from '#core/value-path.mjs';
import { settingsConnections, settingsTerms } from '#web/lib/terms.mjs';

import { createApiServices } from '../api-services.mjs';
import { examples } from '../arguments.mjs';
import { bind, clientOptions, optionPath } from '../context.mjs';
import { readSecret, readValueArg } from '../input.mjs';
import { isInteractive } from '../io.mjs';
import { coerceValue, schemaAt } from '../schema-values.mjs';
import { editSettings } from '../settings-edit.mjs';
import { exportSeed, parseSeedDocument } from '../settings-export.mjs';
import { formatPath, parsePath, resolvePath } from '../settings-path.mjs';
import {
  isSecretPath,
  notePrimary,
  sectionSchema,
  updateSectionConfirmed,
} from '../settings.mjs';
import { askTerms, reviewKinds } from '../terms.mjs';
import { registerListCommands } from './config-lists.mjs';

/** @import { Command } from 'commander' */
/** @import { Path } from '#core/value-path.mjs' */
/** @import { CommandContext, Io, Output } from '../types.d.ts' */

/**
 * Prints a scalar on one line, anything else as YAML.
 *
 * @param {Output} out - The output
 * @param {unknown} value - The value
 * @returns {void}
 */
const printValue = (out, value) => {
  if (value === null) {
    out.line('null');
  } else if (['string', 'number', 'boolean'].includes(typeof value)) {
    out.line(String(value));
  } else {
    out.yaml(value);
  }
};

/**
 * Prints every section, one section, or one value.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} pathText - The section or path, if any
 * @returns {Promise<void>}
 */
const getSetting = async (ctx, pathText) => {
  const client = await ctx.client();

  if (!pathText) {
    const body = await client.get('/settings');

    ctx.out.result(body, data => {
      /** @type {[string, any][]} */
      const sections = Object.entries(data.sections);

      ctx.out.yaml(
        Object.fromEntries(sections.map(([name, { value }]) => [name, value]))
      );

      for (const [name, entry] of sections) {
        if (entry.fromPrimary) {
          notePrimary(ctx.out, { [name]: entry.fromPrimary });
        }
      }
    });

    return;
  }

  const path = parsePath(pathText);
  const section = assertSection(String(path[0]));
  const entry = await client.get(`/settings/${section}`);
  const inner = resolvePath(entry.value, path.slice(1));
  const value = getAt(entry.value, inner);
  const fromPrimary = getAt(entry.fromPrimary, inner);

  ctx.out.result(
    {
      path: formatPath([section, ...inner]),
      value,
      version: entry.version,
      fromPrimary,
    },
    data => {
      printValue(ctx.out, data.value);
      notePrimary(ctx.out, data.fromPrimary);
    }
  );
};

/**
 * The value `config set` stores: a secret read the safe way, the raw text
 * with `--string`, or the text typed by the schema.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ raw: string, path: Path, secret: boolean, schema: any }} options
 * - The argument, the path, whether it is a secret field, and the schema node
 * @returns {Promise<unknown>} The value
 */
const settingValue = async (ctx, { raw, path, secret, schema }) => {
  if (secret && raw === 'null') {
    return null;
  }

  if (secret) {
    const value = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: formatPath(path),
      value: raw,
    });

    return value;
  }

  if (ctx.opts.string) {
    return raw;
  }

  const text = await readValueArg(ctx.io, raw);

  return coerceValue(text, schema);
};

/**
 * Sets one setting, storing secret fields encrypted.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} pathText - The setting
 * @param {string} raw - The value argument
 * @returns {Promise<void>}
 */
const setSetting = async (ctx, pathText, raw) => {
  const client = await ctx.client();
  const path = parsePath(pathText);

  if (path.length < 2) {
    throw invalid(
      'give a key inside the section, e.g. swarm.maxConcurrentJobs'
    );
  }

  const section = assertSection(String(path[0]));
  const schema = await sectionSchema(client, section);
  const current = await client.get(`/settings/${section}`);
  const resolved = resolvePath(current.value, path.slice(1), { create: true });
  const probe = structuredClone(current.value);

  setAt(probe, resolved, 'probe');

  const secret = isSecretPath(section, probe, resolved);
  const value = await settingValue(ctx, {
    raw,
    path,
    secret,
    schema: schemaAt(schema, resolved),
  });
  setAt(probe, resolved, value);
  const receipt = await reviewChanges(ctx, section, current.value, probe);
  const entry = await updateSectionConfirmed(ctx, client, section, draft => {
    if (receipt) {
      Object.assign(draft, receipt);
    }
    setAt(draft, resolvePath(draft, path.slice(1), { create: true }), value);
  });
  const stored = getAt(entry.value, resolved);
  const shown = formatPath([section, ...resolved]);

  ctx.out.result({ path: shown, value: stored, version: entry.version }, () =>
    ctx.out.success(
      `${shown} = ${secret ? '(secret stored)' : JSON.stringify(stored)} (version ${entry.version})`
    )
  );
};

/**
 * Registers `config get`, `config set` and `config unset`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} config - The `config` command
 * @returns {void}
 */
const registerValueCommands = (io, config) => {
  const get = config
    .command('get')
    .argument(
      '[path]',
      'section or path, e.g. swarm, orchestrator.guard.nudgeAfterIdleSec, messaging.channels.telegram'
    )
    .description('print settings (all sections, one section, or one value)');

  bind(io, clientOptions(get), getSetting);

  const set = config
    .command('set')
    .argument(
      '<path>',
      'e.g. swarm.maxConcurrentJobs, dashboard.origins, messaging.channels.telegram.enabled'
    )
    .argument(
      '<value>',
      'typed by the schema (on/off, numbers, null, a,b lists, JSON/YAML); - stdin, @file'
    )
    .option(
      '--string',
      'store the value verbatim as a string (no -, @file or type parsing)'
    )
    .description(
      'set one setting; secret fields are stored encrypted (pass them as -, @file or env:NAME)'
    );

  examples(set, [
    'vespiary config set swarm.maxConcurrentJobs 4',
    'vespiary config set dashboard.origins https://vespiary.example.com',
    'vespiary config set messaging.channels.telegram.enabled off',
    'vespiary config set messaging.notifications.reminderMinutes 60 # repeat pending decision reminders (0 turns them off)',
  ]);
  set.option('--accept-terms', 'accept local model terms');
  bind(io, clientOptions(set, { yes: true }), setSetting);

  const unset = config
    .command('unset')
    .argument(
      '<path>',
      'key to remove or reset to its default, or a list element (e.g. dashboard.origins[0])'
    )
    .description(
      'reset a setting to its default (or remove a map key / list element)'
    );

  bind(io, clientOptions(unset, { yes: true }), async (ctx, pathText) => {
    const client = await ctx.client();
    const path = parsePath(pathText);

    if (path.length < 2) {
      throw invalid(
        'give a key inside the section; use `config reset <section>` for all of it'
      );
    }

    const section = assertSection(String(path[0]));
    const entry = await updateSectionConfirmed(ctx, client, section, draft => {
      deleteAt(draft, resolvePath(draft, path.slice(1)));
    });

    ctx.out.result({ path: pathText, version: entry.version }, () =>
      ctx.out.success(`${pathText} reset (version ${entry.version})`)
    );
  });
};

/**
 * Registers `config reset` and `config edit`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} config - The `config` command
 * @returns {void}
 */
const registerSectionCommands = (io, config) => {
  const reset = config
    .command('reset')
    .argument('<section>', 'settings section, e.g. swarm')
    .description('restore a whole section to its defaults');

  bind(io, clientOptions(reset, { yes: true }), async (ctx, sectionName) => {
    const section = assertSection(sectionName);

    await ctx.confirm(`Reset every ${section} setting to its default?`);

    const client = await ctx.client();
    const entry = await updateSectionConfirmed(
      ctx,
      client,
      section,
      () => ({})
    );

    ctx.out.result(entry, () =>
      ctx.out.success(`${section} reset to defaults (version ${entry.version})`)
    );
  });

  const edit = config
    .command('edit')
    .argument('[section]', 'one section (default: all)')
    .description(
      'edit settings as YAML in $VISUAL / $EDITOR; applied with version checks'
    );

  bind(io, clientOptions(edit), async (ctx, sectionName) => {
    if (!isInteractive(ctx.io)) {
      throw invalid(
        'config edit needs a terminal; in scripts use `vespiary config set` or `vespiary config import`'
      );
    }

    const client = await ctx.client();
    const sections = sectionName
      ? [assertSection(sectionName)]
      : SETTINGS_SECTIONS;
    const changed = await editSettings(
      { io: ctx.io, client },
      { sections, single: sectionName }
    );

    ctx.out.result({ changed }, () =>
      ctx.out.info(
        changed.length > 0 ? `updated: ${changed.join(', ')}` : 'no changes'
      )
    );
  });
};

/**
 * Exports the instance as a seed document, to stdout or a 0600 file.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const exportConfig = async ctx => {
  const client = await ctx.client();
  const seed = await exportSeed(client, {
    withSecretRefs: ctx.opts.withSecretRefs,
    warn: ctx.out.warn,
  });
  const text = ctx.opts.json
    ? `${JSON.stringify(seed, null, 2)}\n`
    : stringifyYaml(seed, { lineWidth: 0 });
  const file = optionPath(ctx, 'output');

  if (!file) {
    ctx.io.stdout.write(text);

    return;
  }

  await writeFileAtomic(file, text, { mode: 0o600 });

  if (ctx.opts.json) {
    ctx.io.stdout.write(`${JSON.stringify({ file }, null, 2)}\n`);
  } else {
    ctx.out.success(`exported to ${file}`);
  }
};

/**
 * Applies a seed document from a file or stdin.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} file - The file, or `-` for stdin
 * @returns {Promise<void>}
 */
const importConfig = async (ctx, file) => {
  const text = await readValueArg(ctx.io, file === '-' ? '-' : `@${file}`);
  const seed = parseSeedDocument(parseYaml(text));
  const client = await ctx.client();
  const kinds = new Set([
    ...(seed.accounts ?? []).map((/** @type {any} */ item) =>
      String(item.provider)
    ),
    ...settingsConnections(seed.settings).map(item => item.kind),
  ]);
  const reviews = await reviewKinds(ctx, kinds);
  const report = await applySeed({
    services: createApiServices(client, reviews),
    seed,
    force: Boolean(ctx.opts.force),
    env: ctx.io.env,
    by: 'cli',
  });

  ctx.out.result(report, data => {
    const parts = Object.entries(data).map(
      ([kind, names]) => `${kind}: ${names.length > 0 ? names.join(', ') : '-'}`
    );

    ctx.out.success(`imported (${parts.join('; ')})`);
  });
};

/**
 * Registers `config export`, `config import` and `config schema`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} config - The `config` command
 * @returns {void}
 */
const registerTransferCommands = (io, config) => {
  const exportCommand = config
    .command('export')
    .option(
      '--with-secret-refs',
      'keep secret:<id> refs (only valid on this instance) instead of env: placeholders'
    )
    .option('-o, --output <file>', 'write to a file (0600) instead of stdout')
    .description(
      'export settings, projects, people and accounts as a seed document (no plaintext secrets)'
    );

  bind(io, clientOptions(exportCommand), exportConfig);

  const importCommand = config
    .command('import')
    .argument(
      '<file>',
      'seed document, or a config.yaml with a seed: key (- for stdin)'
    )
    .option(
      '--force',
      'overwrite settings sections, projects, people and accounts that already exist'
    )
    .description(
      'apply a seed document; without --force only fills what is not set yet'
    );

  bind(
    io,
    clientOptions(
      importCommand.option('--accept-terms', 'accept service terms')
    ),
    importConfig
  );

  const schema = config
    .command('schema')
    .argument('[section]', 'only this section')
    .description('print the JSON Schema of the settings (input shape)');

  bind(io, clientOptions(schema), async (ctx, sectionName) => {
    const client = await ctx.client();
    const body = await client.get('/settings/schema');
    const data = sectionName
      ? body.sections?.[assertSection(sectionName)]
      : body;

    ctx.io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  });
};

/**
 * Registers `vespiary config` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerConfigCommands = (io, program) => {
  const config = program
    .command('config')
    .description('view and change runtime settings (every dashboard setting)');

  registerValueCommands(io, config);
  registerListCommands(io, config);
  registerSectionCommands(io, config);
  registerTransferCommands(io, config);
};

/** @param {CommandContext} ctx - Caller
 * @param {string} section - Settings section
 * @param {any} current - Stored settings
 * @param {any} next - Proposed settings
 * @returns
 * {Promise<{ accepted: boolean; termsVersion: string; } | { termsByKind: { [k: string]: { accepted: boolean; termsVersion: string; }; }; } | undefined>}
 * The terms receipt fields to attach to the settings patch.
 */
const reviewChanges = async (ctx, section, current, next) => {
  const before = settingsConnections({ [section]: current });
  const kinds = new Set();
  for (const { kind, ref } of settingsConnections({ [section]: next })) {
    if (
      before.some(item => item.kind === kind && item.ref === ref) &&
      current[kind]?.model === next[kind]?.model
    ) {
      continue;
    }
    kinds.add(kind);
  }
  const reviews = new Map();
  for (const kind of kinds) {
    const consent = await askTerms(ctx, kind);
    reviews.set(kind, consent);
  }
  return settingsTerms(reviews);
};
