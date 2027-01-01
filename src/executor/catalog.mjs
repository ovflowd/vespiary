import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { readTextFile } from '#core/fs.mjs';
import { isOpencodeV1 } from '#providers/opencode/models.mjs';
import { cannotCallTools, catalogFor } from '#services/catalog/for-job.mjs';
import { readCatalog } from '#services/catalog/index.mjs';

import { ACCOUNT_DIR } from './constants.mjs';
import { removeTree } from './remove-tree.mjs';
import { listenForTools, toolGate } from './tool-policy.mjs';

/** @import {Services} from '#services/types.d.ts' */
/** @import {Skill, Server} from '#services/catalog/hub-index.mjs' */
/** @import {Invocation} from '#providers/types.d.ts' */
/** @import {ExecutorRuntime,TrackedJob} from './types.d.ts' */

const homes = new Map([
  ['claude', 'CLAUDE_CONFIG_DIR'],
  ['codex', 'CODEX_HOME'],
  ['grok', 'GROK_HOME'],
  ['copilot', 'COPILOT_HOME'],
  ['opencode', 'OPENCODE_CONFIG_DIR'],
]);

/** @param {string} provider - Provider of a job
 * @returns {string} The agent program that runs it */
const agentOf = provider =>
  [...LOCAL_PROVIDER_IDS, 'perplexity'].includes(provider)
    ? 'opencode'
    : provider;

/** @param {Invocation} run - Job invocation
 * @param {{provider:string,v1:boolean}} options - Agent
 * @param {string} home - Private account directory
 * @param {Record<string,{command:string,args:string[]}>} entries - Filter processes
 */
export function configure(run, { provider, v1 }, home, entries) {
  const variable = homes.get(provider);
  if (!variable) {
    return;
  }
  run.env[variable] = home;
  if (!Object.keys(entries).length) {
    return;
  }
  if (provider === 'claude') {
    const file = run.files.find(f => f.path.endsWith('mcp.json'));
    if (file) {
      const config = JSON.parse(file.content);
      Object.assign(config.mcpServers, entries);
      file.content = JSON.stringify(config);
    } else {
      const path = join(home, 'mcp.json');
      run.files.push({
        path,
        mode: 0o600,
        content: JSON.stringify({ mcpServers: entries }),
      });
      run.args.unshift('--mcp-config', path);
    }
    claudePermissions(run, home, Object.keys(entries));
  } else if (provider === 'copilot') {
    copilot(run, entries);
  } else if (provider === 'opencode') {
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    config.mcp ??= v1 ? {} : { servers: {} };
    const servers = v1 ? config.mcp : config.mcp.servers;
    for (const [name, { command, args }] of Object.entries(entries)) {
      servers[name] = {
        type: 'local',
        command: [command, ...args],
        enabled: true,
      };
    }
    run.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  } else {
    const path = join(home, 'config.toml');
    const config = run.files.find(f => f.path === path) ?? {
      path,
      content: '',
      mode: 0o600,
    };
    if (!run.files.includes(config)) {
      run.files.push(config);
    }
    for (const [name, { command, args }] of Object.entries(entries)) {
      config.content += `\n[mcp_servers.${name}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
    }
  }
}

/** @param {ExecutorRuntime} runtime - Local sandbox
 * @param {TrackedJob} item - Attempt
 * @param {Invocation} run - Provider files and flags
 * @param {string|null|undefined} version - Detected provider */
export async function deliver(runtime, item, run, version) {
  const { job, model } = item.state;
  const agent = agentOf(job.provider);
  if (
    !runtime.isolated ||
    !homes.has(agent) ||
    cannotCallTools(job.provider, model)
  ) {
    return;
  }
  const { services } = runtime.ctx;
  const catalog = await readCatalog(services);
  if (!catalog) {
    return;
  }
  const { servers, skills } = catalogFor(catalog, job);
  if (!servers.length && !skills.length) {
    return;
  }
  const { dir } = runtime.paths.job(job.id);
  const root = await mkdtemp(join(dir, 'catalog-'));
  item.state.catalogRoot = root;
  await chmod(root, 0o2750);
  const home = item.state.lentLogin
    ? join(dir, ACCOUNT_DIR)
    : join(root, 'home');
  if (!item.state.lentLogin) {
    await mkdir(home);
    await chmod(home, 0o2770);
  }
  item.state.catalogServers = servers.map(({ server, revision }) => ({
    server,
    revision,
  }));
  await openToolGate(runtime, item);
  const entries = await materialize({ servers, root });
  const delivery = await deliverSkills(skills, root, home);
  configure(
    run,
    { provider: agent, v1: isOpencodeV1(version ?? undefined) },
    home,
    entries
  );
  await recordSnapshot(services, job.id, servers, delivery);
}

/** Answers the job's tool calls, also after a restart: its running bridges
 * ask over a socket whose listener ended with the previous daemon.
 * @param {ExecutorRuntime} runtime - Local sandbox
 * @param {TrackedJob} item - Attempt */
export async function openToolGate(runtime, item) {
  const { catalogRoot, catalogServers } = item.state;
  if (!catalogRoot || !catalogServers?.length) {
    return;
  }
  await rm(join(catalogRoot, 'gate'), { force: true });
  item.state.closeCatalog = await listenForTools(
    catalogRoot,
    toolGate(runtime.ctx.services, item.id, catalogServers)
  );
}

/** @param {Services} services - Daemon
 * @param {string} id - Job
 * @param {{server:Server}[]} servers - Available servers
 * @param {Awaited<ReturnType<typeof deliverSkills>>} delivery - Skill availability */
const recordSnapshot = async (
  services,
  id,
  servers,
  { available, warnings }
) => {
  const snapshot = {
    warnings,
    servers: servers.map(({ server }) => ({
      name: server.name,
      tools: server.tools.map(t => t.name),
    })),
    skills: available.map(({ skill }) => ({
      name: skill.name,
      version: skill.version,
    })),
  };
  await services.kv.set('catalog-jobs', id, snapshot);
  await services.audit.record({
    actor: 'executor',
    via: 'job',
    action: 'catalog.available',
    target: id,
    data: snapshot,
  });
};

/** @param {ExecutorRuntime} runtime - Local sandbox
 * @param {TrackedJob} item - Finished attempt */
export async function collectCalls(runtime, item) {
  const root = item.state.catalogRoot;
  if (!root) {
    return;
  }
  const { services } = runtime.ctx;
  try {
    await item.state.closeCatalog?.();
    const snapshot = await services.kv.get('catalog-jobs', item.id);
    for (const server of snapshot?.servers ?? []) {
      const lines = await readTextFile(
        join(root, `${server.name}.json.calls`),
        { maxBytes: 65536 }
      );
      server.used =
        lines?.split('\n').filter(name => server.tools.includes(name)) ?? [];
      for (const tool of server.used) {
        await services.audit.record({
          actor: item.id,
          via: 'job',
          action: 'mcp-server.call',
          target: server.name,
          data: { tool },
        });
      }
    }
    if (snapshot) {
      await services.kv.set('catalog-jobs', item.id, snapshot);
    }
  } finally {
    await removeTree(root);
  }
}

/** @param {Invocation} run - Agent invocation
 * @param {Record<string,object>} entries - Local servers */
const copilot = (run, entries) => {
  const flag = '--additional-mcp-config=';
  const index = run.args.findIndex(arg => arg.startsWith(flag));
  const config =
    index < 0
      ? { mcpServers: {} }
      : JSON.parse(run.args[index].slice(flag.length));
  for (const [name, value] of Object.entries(entries)) {
    config.mcpServers[name] = { ...value, type: 'local', tools: ['*'] };
  }
  const arg = flag + JSON.stringify(config);
  if (index < 0) {
    run.args.unshift(arg);
  } else {
    run.args[index] = arg;
  }
};

/**
 * @param {{root:string,servers:{server:Server}[]}} input - Isolated job files
 * @returns {Promise<Record<string, { command: string; args: string[]; }>>}
 * Checkout paths to track for cleanup.
 */
const materialize = async ({ servers, root }) => {
  /** @type {Record<string,{command:string,args:string[]}>} */
  const entries = {};
  for (const { server } of servers) {
    const file = join(root, `${server.name}.json`);
    await writeFile(file, JSON.stringify(server), { mode: 0o440 });
    await writeFile(`${file}.calls`, '');
    await chmod(`${file}.calls`, 0o660);
    entries[server.name] = {
      command: process.execPath,
      args: [
        fileURLToPath(new URL('../mcp/job-bridge.mjs', import.meta.url)),
        file,
      ],
    };
  }
  return entries;
};

/** Publish only complete skill directories, keeping partial writes out of the agent home.
 * @param {{skill:Skill}[]} skills - Applicable pins
 * @param {string} root - Private staging area
 * @param {string} home - Agent home
 * @returns {Promise<{ available: { skill: Skill; }[]; warnings: string[]; }>}
 * Available skills and sanitized warnings for those that could not be installed.
 */
const deliverSkills = async (skills, root, home) => {
  const available = [];
  /** @type {string[]} */
  const warnings = [];
  const folder = join(root, 'skills');
  for (const pin of skills) {
    const { skill } = pin;
    try {
      await mkdir(folder, { recursive: true, mode: 0o750 });
      const stage = await mkdtemp(join(root, 'skill-'));
      await chmod(stage, 0o750);
      for (const [path, text] of Object.entries(skill.files)) {
        const destination = join(stage, path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o750 });
        await writeFile(destination, text, { flag: 'wx', mode: 0o440 });
      }
      await rename(stage, join(folder, skill.name));
      available.push(pin);
    } catch (error) {
      warnings.push(skillWarning(skill.name, error));
    }
  }
  if (available.length) {
    try {
      await rename(folder, join(home, 'skills'));
    } catch (error) {
      for (const { skill } of available) {
        warnings.push(skillWarning(skill.name, error));
      }
      available.length = 0;
    }
  }
  return { available, warnings };
};

/** Keep private host paths out of the job view.
 * @param {string} name - Skill
 * @param {unknown} error - Filesystem failure
 * @returns {string} A warning suitable for the job log.
 */
const skillWarning = (name, error) => {
  const reason =
    error instanceof Error && 'code' in error
      ? error.code
      : 'file write failed';
  return `skill ${name} unavailable: ${reason}`;
};

/** Claude in print mode cannot prompt for an approved tool.
 * @param {Invocation} run - Agent invocation
 * @param {string} home - Private account directory
 * @param {string[]} names - Filtered bridges */
const claudePermissions = (run, home, names) => {
  const file = run.files.find(f => f.path.endsWith('claude-settings.json'));
  const settings = file ? JSON.parse(file.content) : {};
  settings.permissions ??= {};
  settings.permissions.allow ??= [];
  settings.permissions.allow.push(...names.map(name => `mcp__${name}__*`));
  const content = JSON.stringify(settings);
  if (file) {
    file.content = content;
  } else {
    const path = join(home, 'claude-settings.json');
    run.files.push({ path, mode: 0o600, content });
    run.args.unshift('--settings', path);
  }
};
