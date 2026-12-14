import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { bootstrapFileSchema } from "../../config/bootstrap.js";
import { applySeed } from "../../config/seed.js";
import { assertSection, isPlainObject, SETTINGS_SECTIONS, secretPaths } from "../../config/settings.js";
import { invalid } from "../../core/errors.js";
import { writeFileAtomic } from "../../core/fs.js";
import { deleteAt, getAt, setAt } from "../../core/value-path.js";
import { isSecretRef } from "../../services/secrets.js";
import { createApiServices } from "../api-services.js";
import { bind, clientOptions, examples } from "../context.js";
import { readSecret, readValueArg } from "../input.js";
import { isSecretPath, updateSection } from "../settings.js";
import { coerceValue, formatPath, parsePath, resolvePath, schemaAt } from "../values.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */
/** @import { Client } from '../client.js' */

/**
 * @param {unknown} a
 * @param {unknown} b
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * @param {unknown} value
 */
function isScalar(value) {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

/**
 * @param {CommandContext} ctx
 * @param {unknown} value
 */
function printValue(ctx, value) {
  if (isScalar(value)) ctx.out.line(value === null ? "null" : String(value));
  else ctx.out.yaml(value);
}

/**
 * @param {Client} client
 * @param {string} section
 */
async function sectionSchema(client, section) {
  const body = await client.get("/settings/schema");
  return body.sections?.[section] ?? null;
}

/**
 * Environment-variable placeholder for a secret that an export cannot contain (e.g. `messaging.channels.telegram.
 * secrets.botToken` → `VESPIARY_MESSAGING_TELEGRAM_BOTTOKEN`), so the file can be imported elsewhere with `env:`.
 * @param {string[]} parts
 */
function envPlaceholder(parts) {
  return `env:VESPIARY_${parts
    .join("_")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")}`;
}

/**
 * Seed document (the `seed:` shape of config.yaml) describing this instance: written settings sections, projects,
 * people and accounts. Secrets are never exported: they become `env:` placeholders, or stay `secret:<id>` refs (only
 * meaningful on the same instance) with `withSecretRefs`.
 * @param {Client} client
 * @param {{ withSecretRefs?: boolean }} options
 */
async function exportSeed(client, options) {
  const settingsBody = await client.get("/settings");
  /** @type {Record<string, unknown>} */
  const settings = {};
  for (const section of SETTINGS_SECTIONS) {
    const entry = settingsBody.sections?.[section];
    if (!entry || entry.version === 0) continue;
    const value = structuredClone(entry.value);
    for (const path of secretPaths(section, value)) {
      const current = getAt(value, path);
      if (!isSecretRef(current)) continue;
      if (options.withSecretRefs) continue;
      const named = path.map((key, index) => {
        if (typeof key !== "number") return String(key);
        const item = /** @type {any} */ (getAt(value, path.slice(0, index + 1)));
        return item?.id ? String(item.id) : String(key);
      });
      setAt(
        value,
        path,
        envPlaceholder([section, ...named.filter((part) => part !== "channels" && part !== "secrets")]),
      );
    }
    settings[section] = value;
  }
  const projectsBody = await client.get("/projects");
  const projects = projectsBody.projects.map((/** @type {any} */ project) => ({
    name: project.name,
    sourceKind: project.sourceKind,
    source: project.source,
    defaultBranch: project.defaultBranch,
    setupCommand: project.setupCommand,
    pushBranches: project.pushBranches,
    labels: project.labels,
    providerOverrides: project.providerOverrides,
  }));
  const peopleBody = await client.get("/people");
  const people = peopleBody.people.map((/** @type {any} */ person) => ({
    name: person.name,
    roles: person.roles,
    identities: person.identities,
    preferDm: person.preferDm,
  }));
  const accountsBody = await client.get("/accounts");
  const accounts = accountsBody.accounts.map((/** @type {any} */ account) => ({
    provider: account.provider,
    label: account.label,
    authKind: account.authKind,
    enabled: account.enabled,
    weight: account.weight,
    limits: account.limits,
    ...(account.authKind === "cli_login"
      ? {}
      : { secret: envPlaceholder(["account", account.provider, account.label]) }),
  }));
  return { settings, projects, people, accounts };
}

/**
 * Accepts a seed document or a whole bootstrap config with a `seed:` key.
 * @param {unknown} document
 */
function parseSeedDocument(document) {
  if (!isPlainObject(document)) throw invalid("the import file must be a YAML/JSON mapping");
  const seed = Object.hasOwn(document, "seed") ? document.seed : document;
  const result = bootstrapFileSchema.shape.seed.safeParse(seed);
  if (!result.success) throw invalid(`invalid seed document: ${result.error.message}`);
  return result.data;
}

/**
 * Splits `$VISUAL`/`$EDITOR` into argv without a shell (quoted arguments are not supported, paths with spaces are).
 * @param {NodeJS.ProcessEnv} env
 */
function editorCommand(env) {
  const raw = (env.VISUAL || env.EDITOR || "vi").trim();
  const parts = raw.split(/\s+/);
  return { command: /** @type {string} */ (parts[0]), args: parts.slice(1) };
}

/**
 * @param {Io} io
 * @param {string} file
 */
function runEditor(io, file) {
  const { command, args } = editorCommand(io.env);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args, file], { stdio: "inherit", env: io.env });
    child.on("error", (error) => reject(invalid(`cannot start editor ${command}: ${error.message}`)));
    child.on("exit", (code) => {
      if (code === 0) resolvePromise(undefined);
      else reject(invalid(`editor ${command} exited with ${code}; nothing changed`));
    });
  });
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerConfigCommands(io, program) {
  const config = program.command("config").description("view and change runtime settings (every dashboard setting)");

  bind(
    io,
    clientOptions(
      config
        .command("get")
        .argument(
          "[path]",
          "section or path, e.g. swarm, orchestrator.guard.nudgeAfterIdleSec, messaging.channels.telegram",
        )
        .description("print settings (all sections, one section, or one value)"),
    ),
    async (ctx, pathText) => {
      const client = await ctx.client();
      if (!pathText) {
        const body = await client.get("/settings");
        ctx.out.result(body, (data) =>
          ctx.out.yaml(
            Object.fromEntries(
              Object.entries(data.sections).map(([name, entry]) => [name, /** @type {any} */ (entry).value]),
            ),
          ),
        );
        return;
      }
      const path = parsePath(pathText);
      const section = assertSection(String(path[0]));
      const entry = await client.get(`/settings/${section}`);
      const inner = resolvePath(entry.value, path.slice(1));
      const value = getAt(entry.value, inner);
      ctx.out.result({ path: formatPath([section, ...inner]), value, version: entry.version }, (data) =>
        printValue(ctx, data.value),
      );
    },
  );

  bind(
    io,
    clientOptions(
      examples(
        config
          .command("set")
          .argument("<path>", "e.g. swarm.maxConcurrentJobs, dashboard.origins, messaging.channels.telegram.enabled")
          .argument("<value>", "typed by the schema (on/off, numbers, null, a,b lists, JSON/YAML); - stdin, @file")
          .option("--string", "store the value verbatim as a string (no -, @file or type parsing)")
          .description("set one setting; secret fields are stored encrypted (pass them as -, @file or env:NAME)"),
        [
          "vespiary config set swarm.maxConcurrentJobs 4",
          "vespiary config set dashboard.origins https://vespiary.example.com",
          "vespiary config set messaging.channels.telegram.enabled off",
        ],
      ),
    ),
    async (ctx, pathText, raw) => {
      const client = await ctx.client();
      const path = parsePath(pathText);
      if (path.length < 2) throw invalid("give a key inside the section, e.g. swarm.maxConcurrentJobs");
      const section = assertSection(String(path[0]));
      const schema = await sectionSchema(client, section);
      const current = await client.get(`/settings/${section}`);
      const resolvedPath = resolvePath(current.value, path.slice(1), { create: true });
      const probe = structuredClone(current.value);
      setAt(probe, resolvedPath, "probe");
      const secret = isSecretPath(section, probe, resolvedPath);
      /** @type {unknown} */
      let value;
      if (secret && raw === "null") {
        value = null;
      } else if (secret) {
        value = await readSecret({ io: ctx.io, out: ctx.out, flag: formatPath(path), value: raw });
      } else if (ctx.opts.string) {
        value = raw;
      } else {
        const text = await readValueArg(ctx.io, raw);
        value = coerceValue(text, schemaAt(schema, resolvedPath));
      }
      const entry = await updateSection(client, section, (draft) => {
        const target = resolvePath(draft, path.slice(1), { create: true });
        setAt(draft, target, value);
      });
      const stored = getAt(entry.value, resolvedPath);
      ctx.out.result({ path: formatPath([section, ...resolvedPath]), value: stored, version: entry.version }, () =>
        ctx.out.success(
          `${formatPath([section, ...resolvedPath])} = ${secret ? "(secret stored)" : JSON.stringify(stored)} (version ${entry.version})`,
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(
      config
        .command("unset")
        .argument("<path>", "key to remove or reset to its default, or a list element (e.g. dashboard.origins[0])")
        .description("reset a setting to its default (or remove a map key / list element)"),
    ),
    async (ctx, pathText) => {
      const client = await ctx.client();
      const path = parsePath(pathText);
      if (path.length < 2) throw invalid("give a key inside the section; use `config reset <section>` for all of it");
      const section = assertSection(String(path[0]));
      const entry = await updateSection(client, section, (draft) => {
        deleteAt(draft, resolvePath(draft, path.slice(1)));
      });
      ctx.out.result({ path: pathText, version: entry.version }, () =>
        ctx.out.success(`${pathText} reset (version ${entry.version})`),
      );
    },
  );

  for (const [name, description] of /** @type {const} */ ([
    ["add", "append values to a list setting (e.g. dashboard.origins https://hive.example.com)"],
    ["remove", "remove values from a list setting"],
  ])) {
    bind(
      io,
      clientOptions(
        config
          .command(name)
          .argument("<path>", "a list setting")
          .argument("<values...>", "one or more items")
          .description(description),
      ),
      async (ctx, pathText, values) => {
        const client = await ctx.client();
        const path = parsePath(pathText);
        const section = assertSection(String(path[0]));
        const schema = await sectionSchema(client, section);
        const node = schemaAt(schema, path.slice(1));
        const itemNode =
          node?.items ?? node?.anyOf?.find((/** @type {any} */ branch) => branch.type === "array")?.items;
        /** @type {unknown[]} */
        const items = values.map((/** @type {string} */ value) => coerceValue(value, itemNode));
        const entry = await updateSection(client, section, (draft) => {
          const target = resolvePath(draft, path.slice(1));
          const list = getAt(draft, target);
          if (!Array.isArray(list)) throw invalid(`${pathText} is not a list`);
          const next =
            name === "add"
              ? [...list, ...items.filter((item) => !list.some((existing) => same(existing, item)))]
              : list.filter((existing) => !items.some((item) => same(existing, item)));
          setAt(draft, target, next);
        });
        const list = getAt(entry.value, resolvePath(entry.value, path.slice(1)));
        ctx.out.result({ path: pathText, value: list, version: entry.version }, () =>
          ctx.out.success(`${pathText} = ${JSON.stringify(list)} (version ${entry.version})`),
        );
      },
    );
  }

  bind(
    io,
    clientOptions(
      config
        .command("reset")
        .argument("<section>", "settings section, e.g. swarm")
        .description("restore a whole section to its defaults"),
      { yes: true },
    ),
    async (ctx, sectionName) => {
      const section = assertSection(sectionName);
      await ctx.confirm(`Reset every ${section} setting to its default?`);
      const client = await ctx.client();
      const entry = await updateSection(client, section, () => ({}));
      ctx.out.result(entry, () => ctx.out.success(`${section} reset to defaults (version ${entry.version})`));
    },
  );

  bind(
    io,
    clientOptions(
      config
        .command("edit")
        .argument("[section]", "one section (default: all)")
        .description("edit settings as YAML in $VISUAL / $EDITOR; applied with version checks"),
    ),
    async (ctx, sectionName) => {
      const client = await ctx.client();
      const sections = sectionName ? [assertSection(sectionName)] : SETTINGS_SECTIONS;
      /** @type {Record<string, { value: any, version: number }>} */
      const before = {};
      for (const section of sections) {
        const entry = await client.get(`/settings/${section}`);
        before[section] = { value: entry.value, version: entry.version };
      }
      const document = sectionName
        ? before[sectionName]?.value
        : Object.fromEntries(Object.entries(before).map(([name, entry]) => [name, entry.value]));
      const dir = await mkdtemp(join(tmpdir(), "vespiary-edit-"));
      const file = join(dir, `${sectionName ?? "settings"}.yaml`);
      try {
        await writeFile(
          file,
          `# Vespiary settings. Secret fields show secret:<id> refs; replace one with plaintext to change it.\n${stringifyYaml(document, { lineWidth: 0 })}`,
          { mode: 0o600 },
        );
        await runEditor(ctx.io, file);
        const text = await readFile(file, "utf8");
        const edited = parseYaml(text);
        const editedSections = sectionName ? { [sectionName]: edited } : edited;
        if (!isPlainObject(editedSections)) throw invalid("the edited file must be a mapping");
        /** @type {string[]} */
        const changed = [];
        for (const section of sections) {
          const next = editedSections[section];
          const previous = /** @type {{ value: any, version: number }} */ (before[section]);
          if (next === undefined || JSON.stringify(next) === JSON.stringify(previous.value)) continue;
          if (!isPlainObject(next)) throw invalid(`${section} must be a mapping`);
          await client.put(`/settings/${section}`, next, { headers: { "if-match": `"${previous.version}"` } });
          changed.push(section);
        }
        ctx.out.result({ changed }, () =>
          ctx.out.info(changed.length ? `updated: ${changed.join(", ")}` : "no changes"),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  bind(
    io,
    clientOptions(
      config
        .command("export")
        .option(
          "--with-secret-refs",
          "keep secret:<id> refs (only valid on this instance) instead of env: placeholders",
        )
        .option("-o, --output <file>", "write to a file (0600) instead of stdout")
        .description("export settings, projects, people and accounts as a seed document (no plaintext secrets)"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const seed = await exportSeed(client, { withSecretRefs: ctx.opts.withSecretRefs });
      const text = ctx.opts.json ? `${JSON.stringify(seed, null, 2)}\n` : stringifyYaml(seed, { lineWidth: 0 });
      if (ctx.opts.output) {
        const file = resolve(ctx.io.cwd, ctx.opts.output);
        await writeFileAtomic(file, text, { mode: 0o600 });
        if (!ctx.opts.json) ctx.out.success(`exported to ${file}`);
        else ctx.io.stdout.write(`${JSON.stringify({ file }, null, 2)}\n`);
        return;
      }
      ctx.io.stdout.write(text);
    },
  );

  bind(
    io,
    clientOptions(
      config
        .command("import")
        .argument("<file>", "seed document, or a config.yaml with a seed: key (- for stdin)")
        .option("--force", "overwrite settings sections, projects, people and accounts that already exist")
        .description("apply a seed document; without --force only fills what is not set yet"),
    ),
    async (ctx, file) => {
      const text = await readValueArg(ctx.io, file === "-" ? "-" : `@${file}`);
      const seed = parseSeedDocument(parseYaml(text));
      const client = await ctx.client();
      const report = await applySeed({
        services: createApiServices(client),
        seed,
        force: Boolean(ctx.opts.force),
        env: ctx.io.env,
        by: "cli",
      });
      ctx.out.result(report, (data) => {
        const parts = Object.entries(data).map(([kind, names]) => `${kind}: ${names.length ? names.join(", ") : "-"}`);
        ctx.out.success(`imported (${parts.join("; ")})`);
      });
    },
  );

  bind(
    io,
    clientOptions(
      config
        .command("schema")
        .argument("[section]", "only this section")
        .description("print the JSON Schema of the settings (input shape)"),
    ),
    async (ctx, sectionName) => {
      const client = await ctx.client();
      const body = await client.get("/settings/schema");
      const data = sectionName ? body.sections?.[assertSection(sectionName)] : body;
      ctx.io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    },
  );
}
