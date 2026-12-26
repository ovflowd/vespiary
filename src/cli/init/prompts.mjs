import { userInfo } from 'node:os';
import { isAbsolute } from 'node:path';

import {
  MAX_CONCURRENT_JOBS,
  PLATFORMS,
  PROVIDER_IDS,
} from '#config/constants.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { isRoot } from '#core/owners.mjs';
import { resolveHome } from '#core/paths.mjs';
import {
  AGENTS,
  AGENT_NAMES,
  parseAgentList,
} from '#providers/install-plan.mjs';

import {
  DEFAULT_LISTEN,
  PLATFORM_SECRETS,
  POSTGRES_URL,
} from '../constants.mjs';
import { ROOT_INIT } from '../root.mjs';
import { which } from '../system.mjs';
import { parseListen, parseProjectArg } from './arguments.mjs';
import { askCapabilities, jobAgents } from './capabilities.mjs';
import { initConfigFile } from './config-file.mjs';

/**
 * @import {
 *   AgentName,
 *   ClusterMode,
 *   CommandContext,
 *   InitInput,
 *   ServiceKind,
 * } from '../types.d.ts'
 */

const CLUSTER_OPTIONS = /** @type {const} */ ([
  { value: 'standalone', label: 'Standalone', hint: 'one machine, sqlite' },
  {
    value: 'satellite',
    label: 'Satellite worker',
    hint: 'joins a primary over HTTPS',
  },
  {
    value: 'member',
    label: 'Cluster member',
    hint: 'shared PostgreSQL, orchestrator failover',
  },
]);

const CREDENTIAL_OPTIONS = /** @type {const} */ ([
  { value: 'cli_login', label: "Use the CLI's own login on this machine" },
  { value: 'api_key', label: 'API key' },
  { value: 'oauth_token', label: 'OAuth token' },
  { value: 'skip', label: 'Later (vespiary accounts add)' },
]);

const PROVIDER_OPTIONS = PROVIDER_IDS.map(id => ({ value: id }));

/**
 * Accepts an absolute path.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const absolutePath = value =>
  value && isAbsolute(value) ? undefined : 'an absolute path';

/**
 * Accepts an http(s) URL.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const httpUrl = value => {
  const url = URL.parse(value ?? '');

  if (!url) {
    return 'not a URL';
  }

  return url.protocol === 'https:' || url.protocol === 'http:'
    ? undefined
    : 'http(s):// only';
};

/**
 * Accepts an http(s) URL or nothing.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const optionalHttpUrl = value => (value ? httpUrl(value) : undefined);

/**
 * Accepts a PostgreSQL URL or a value reference.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const postgresUrl = value =>
  value && POSTGRES_URL.test(value)
    ? undefined
    : 'postgres://..., env:NAME or file:/path';

/**
 * Accepts a listen address.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const listenAddress = value => {
  try {
    parseListen(value ?? '');

    return undefined;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

/**
 * Accepts a job count from 0 to `MAX_CONCURRENT_JOBS`.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
const jobCount = value =>
  /^\d+$/.test(value ?? '') && Number(value) <= MAX_CONCURRENT_JOBS
    ? undefined
    : `0-${MAX_CONCURRENT_JOBS}`;

/**
 * A validator for project specs relative to `cwd`; empty ends the list.
 *
 * @param {string} cwd - The working directory
 * @returns {(value: string | undefined) => string | undefined} The validator
 */
const projectSpec = cwd => value => {
  if (!value) {
    return undefined;
  }

  try {
    parseProjectArg(value, cwd);

    return undefined;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

/**
 * Asks how this node runs, and what joining or a shared store needs.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askNodeMode = async ({ prompt }, input) => {
  if (!input.cluster) {
    const cluster = await prompt.select({
      message: 'How does this node run?',
      options: [...CLUSTER_OPTIONS],
      initialValue: 'standalone',
    });

    input.cluster = /** @type {ClusterMode} */ (cluster);
  }

  if (input.cluster === 'satellite' && !input.join) {
    const url = await prompt.text({
      message: 'Primary URL',
      placeholder: 'https://vespiary.example.com',
      validate: httpUrl,
    });
    const token = await prompt.password({
      message: 'Node token (vespiary tokens create --role node on the primary)',
    });

    input.join = { url, token, insecure: false };
  }

  if (input.cluster === 'member' && !input.store) {
    const url = await prompt.text({
      message:
        'PostgreSQL URL (env:NAME keeps the password out of config.yaml)',
      placeholder: 'env:VESPIARY_STORE_URL',
      validate: postgresUrl,
    });

    input.store = { driver: 'postgres', url };
  }

  if (!input.listen) {
    const listen = await prompt.text({
      message:
        'Listen address (keep loopback and put HTTPS in front for remote access)',
      initialValue: `${DEFAULT_LISTEN.host}:${DEFAULT_LISTEN.port}`,
      validate: listenAddress,
    });

    input.listen = parseListen(listen);
  }
};

/**
 * Asks for one agent role's provider and model.
 *
 * @param {CommandContext['prompt']} prompt - The prompter
 * @param {{ agent: string, model: string, initialValue: string }} options - The
 * questions' subjects and the default provider
 * @returns {Promise<{ provider: string, model: string | null }>} The choice
 */
const askAgent = async (prompt, { agent, model: subject, initialValue }) => {
  const provider = await prompt.select({
    message: `${agent} agent`,
    options: PROVIDER_OPTIONS,
    initialValue,
  });
  const model = await prompt.text({
    message: `${subject} model (empty = the CLI's default)`,
  });

  return { provider, model: model || null };
};

/**
 * Asks for the public URL, the agents, the job limit and the owner.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askInstance = async ({ prompt }, input) => {
  if (input.publicUrl === undefined) {
    const publicUrl = await prompt.text({
      message:
        'Public dashboard URL (optional, e.g. https://vespiary.example.com; empty for localhost only)',
      validate: optionalHttpUrl,
    });

    if (publicUrl) {
      input.publicUrl = publicUrl;
    }
  }

  if (!input.orchestrator) {
    input.orchestrator = await askAgent(prompt, {
      agent: 'Orchestrator',
      model: 'Orchestrator',
      initialValue: 'claude',
    });
  }

  if (!input.swarm) {
    input.swarm = await askAgent(prompt, {
      agent: 'Swarm (worker)',
      model: 'Swarm',
      initialValue: 'codex',
    });
  }

  if (input.maxJobs === undefined) {
    const maxJobs = await prompt.text({
      message: 'Concurrent jobs on this node',
      initialValue: '3',
      validate: jobCount,
    });

    input.maxJobs = Number(maxJobs);
  }

  const hasOwner = input.people.some(person =>
    /** @type {string[]} */ (person.roles).includes('owner')
  );

  if (!hasOwner) {
    const name = await prompt.text({
      message: 'Your name (the owner)',
      initialValue: userInfo().username,
    });

    input.people.push({ name, roles: ['owner'] });
  }
};

/**
 * Asks for projects until an empty answer.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askProjects = async ({ prompt, io }, input) => {
  if (input.projects.length > 0) {
    return;
  }

  for (;;) {
    const spec = await prompt.text({
      message:
        'Add a project as name=<git-url|path>[@branch] (empty to continue)',
      validate: projectSpec(io.cwd),
    });

    if (!spec) {
      return;
    }

    input.projects.push(parseProjectArg(spec, io.cwd));
  }
};

/**
 * Asks how each chosen provider logs in.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askAccounts = async ({ prompt }, input) => {
  if (input.accounts.length > 0) {
    return;
  }

  const used = new Set(
    [input.orchestrator?.provider, input.swarm?.provider].filter(Boolean)
  );

  for (const provider of /** @type {Set<string>} */ (used)) {
    const kind = await prompt.select({
      message: `${provider} credentials`,
      options: [...CREDENTIAL_OPTIONS],
      initialValue: 'cli_login',
    });

    if (kind === 'skip') {
      continue;
    }

    let secret;

    if (kind !== 'cli_login') {
      secret = await prompt.password({
        message: `${provider} ${kind === 'api_key' ? 'API key' : 'OAuth token'}`,
      });
    }

    input.accounts.push({
      provider,
      label: 'default',
      authKind: kind,
      ...(secret ? { secret } : {}),
    });
  }
};

/**
 * Asks for chat platforms and their secrets.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askChannels = async ({ prompt }, input) => {
  if (input.channels.length > 0) {
    return;
  }

  const platforms = await prompt.multiselect({
    message: 'Chat platforms (space to select, enter to continue)',
    options: PLATFORMS.map(platform => ({ value: platform })),
    required: false,
  });

  for (const platform of platforms) {
    /** @type {Record<string, string>} */
    const secrets = {};

    for (const { key, label } of PLATFORM_SECRETS[platform]) {
      secrets[key] = await prompt.password({ message: label });
    }

    input.channels.push({ id: platform, platform, secrets, group: null });
  }
};

/**
 * Offers to install the agent CLIs missing from PATH, preselecting the
 * chosen ones.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @param {readonly AgentName[]} [offered] - The CLIs this node may need
 * @returns {Promise<void>}
 */
const askInstallAgents = async (
  { prompt, io },
  input,
  offered = AGENT_NAMES
) => {
  if (input.installAgents) {
    return;
  }

  /** @type {AgentName[]} */
  const missing = [];

  for (const name of offered) {
    const found = await which(AGENTS[name].binary, io.env);

    if (!found) {
      missing.push(name);
    }
  }

  if (missing.length === 0) {
    return;
  }

  const wanted = new Set([input.orchestrator?.provider, input.swarm?.provider]);
  const chosen = await prompt.multiselect({
    message: 'Install agent CLIs now (official npm packages, no sudo)',
    options: missing.map(name => ({ value: name, label: AGENTS[name].label })),
    initialValues: missing.filter(name => wanted.has(name)),
    required: false,
  });

  input.installAgents = parseAgentList(chosen);
};

/**
 * Offers a systemd user unit when systemctl exists. As root there is none to
 * offer: a daemon installed by init runs as the user who runs init.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askService = async ({ prompt, io }, input) => {
  if (input.service) {
    return;
  }

  const systemctl = await which('systemctl', io.env);

  if (!systemctl) {
    return;
  }

  if (isRoot()) {
    prompt.info(ROOT_INIT);
    input.service = 'none';

    return;
  }

  const service = await prompt.select({
    message: 'Run Vespiary as a service?',
    options: [
      {
        value: 'systemd-user',
        label: 'systemd user service',
        hint: 'no root needed',
      },
      { value: 'none', label: 'No, I start it myself' },
    ],
    initialValue: 'systemd-user',
  });

  input.service = /** @type {ServiceKind} */ (service);
};

/**
 * Asks for the data directory, and whether to answer again when it is
 * already set up.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<boolean>} False when the user keeps the existing setup
 */
const askHome = async ({ prompt, io }, input) => {
  if (!input.home) {
    input.home = await prompt.text({
      message: 'Data directory',
      initialValue: resolveHome(io.env),
      validate: absolutePath,
    });
  }

  if (input.force || !pathExistsSync(initConfigFile(input.home, io.env))) {
    return true;
  }

  const overwrite = await prompt.confirm({
    message: `${input.home} is already set up. Answer the setup questions again and overwrite what they cover?`,
    initialValue: false,
  });

  if (overwrite) {
    input.force = true;
  }

  return overwrite;
};

/**
 * Fills whatever the flags left open by asking, with sensible defaults.
 * Flags always win over questions.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
export const promptMissing = async (ctx, input) => {
  ctx.prompt.intro('Vespiary setup');

  const answerAgain = await askHome(ctx, input);

  if (!answerAgain) {
    return;
  }

  await askNodeMode(ctx, input);

  if (input.cluster === 'satellite') {
    await askCapabilities(ctx, input);

    // Agent CLIs are only needed where the node runs jobs, and on a Mac only
    // OpenCode, which runs the local models.
    if (input.capabilities?.includes('agents')) {
      await askInstallAgents(ctx, input, jobAgents());
    }

    return;
  }

  await askInstance(ctx, input);
  await askProjects(ctx, input);
  await askAccounts(ctx, input);
  await askChannels(ctx, input);
  await askInstallAgents(ctx, input);
  await askService(ctx, input);
};
