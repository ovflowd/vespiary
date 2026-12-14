import { mkdir, readFile, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

import { invalid } from "../core/errors.js";
import { isNotFound, writeFileAtomic } from "../core/fs.js";
import { commandFailure, runCommand } from "../core/process.js";
import { AGENT_SOCKET_UNIT, AGENT_USER, renderAgentUnits, renderUnit, UNIT_NAME, unitPath } from "./systemd.js";

/**
 * @typedef {object} ServiceResult
 * @property {'user' | 'system'} scope
 * @property {string} path
 * @property {string} unit
 * @property {'printed' | 'created' | 'updated' | 'unchanged'} file
 * @property {{ ok: boolean, steps: string[], detail?: string } | null} systemctl
 * @property {string[]} hints
 */

/**
 * @param {string} path
 */
async function readIfExists(path) {
  try {
    const text = await readFile(path, "utf8");
    return text;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * The home directory of a local account (for the unit's PATH), via getent.
 * @param {string} user
 * @param {NodeJS.ProcessEnv} env
 */
async function homeOf(user, env) {
  if (user === userInfo().username) return userInfo().homedir;
  const result = await runCommand("getent", ["passwd", user], { env });
  const home = result.code === 0 ? result.stdout.split(":")[5] : undefined;
  if (!home) throw invalid(`no local user ${user}`);
  return home;
}

/**
 * The agent user for a system unit, once it exists and its launcher socket is installed
 * (deploy/systemd/vespiary-agent.socket). A unit naming it before then would lease no jobs.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | null>}
 */
async function installedAgentUser(env) {
  const user = await runCommand("getent", ["passwd", AGENT_USER], { env });
  if (user.code !== 0) return null;
  const socket = await runCommand("systemctl", ["show", "--property=LoadState", "--value", AGENT_SOCKET_UNIT], {
    env,
  });
  return socket.code === 0 && socket.stdout.trim() === "loaded" ? AGENT_USER : null;
}

/**
 * @param {string} path
 * @param {string} text
 * @returns {Promise<'created' | 'updated' | 'unchanged'>}
 */
async function writeUnit(path, text) {
  const previous = await readIfExists(path);
  const file = previous === null ? "created" : previous === text ? "unchanged" : "updated";
  if (file !== "unchanged") {
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFileAtomic(path, text, { mode: 0o644 });
  }
  return file;
}

/**
 * A system install as root also writes and enables the agent launcher, so jobs run as the agent user once it exists.
 * Creating that user is left to the admin: the hint has the command.
 * @param {{ home: string, user: string, group: string, userHome: string, env: NodeJS.ProcessEnv, hints: string[] }} options
 */
async function installAgentLauncher({ home, user, group, userHome, env, hints }) {
  const units = renderAgentUnits({ home, user, group, userHome });
  for (const [name, text] of Object.entries(units)) await writeUnit(join("/etc/systemd/system", name), text);
  for (const args of [["daemon-reload"], ["enable", "--now", AGENT_SOCKET_UNIT]]) {
    const result = await runCommand("systemctl", args, { env });
    if (result.code !== 0) {
      hints.push(`could not enable ${AGENT_SOCKET_UNIT} (${commandFailure(result)})`);
      return;
    }
  }
  const agent = await runCommand("getent", ["passwd", AGENT_USER], { env });
  if (agent.code !== 0) {
    hints.push(
      `jobs run as the agent user once it exists: useradd --system --no-create-home --home-dir /nonexistent --gid ${group} --shell /usr/sbin/nologin ${AGENT_USER}, then run this again`,
    );
  }
}

/**
 * Writes (or prints) the systemd unit and enables it. Never escalates: a system unit needs this process to already be
 * root, otherwise it explains the exact commands to run. As root it also installs the agent launcher units.
 * @param {{ scope: 'user' | 'system', print?: boolean, start?: boolean, user?: string, home: string,
 *   configFile?: string | null, env: NodeJS.ProcessEnv }} options
 * @returns {Promise<ServiceResult>}
 */
export async function installService(options) {
  const { scope, env } = options;
  const user = scope === "system" ? (options.user ?? userInfo().username) : undefined;
  let userHome;
  if (user) userHome = await homeOf(user, env);
  const path = unitPath(scope, env);
  /** @type {string[]} */
  const hints = [];
  const root = process.getuid?.() === 0;
  if (scope === "system" && !options.print && !root) {
    throw invalid(
      `writing ${path} needs root. Run this as root to also install the agent launcher, or: vespiary install service --systemd-system --print | sudo tee ${path} >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now ${UNIT_NAME}`,
    );
  }
  if (scope === "system" && user && userHome && !options.print) {
    await installAgentLauncher({ home: options.home, user, group: user, userHome, env, hints });
  }
  let agentUser = null;
  if (scope === "system") agentUser = await installedAgentUser(env);
  const unit = renderUnit({ scope, home: options.home, configFile: options.configFile, user, userHome, agentUser });
  if (scope === "system" && !agentUser) {
    hints.push(
      `jobs will run as ${user}, which can read master.key and the database; to run them as ${AGENT_USER}, set up the user and ${AGENT_SOCKET_UNIT} (docs/security.md#agent-user) and run this again`,
    );
  }
  if (options.print) return { scope, path, unit, file: "printed", systemctl: null, hints };

  const file = await writeUnit(path, unit);

  const scopeArgs = scope === "user" ? ["--user"] : [];
  /** @type {string[][]} */
  const steps = [
    [...scopeArgs, "daemon-reload"],
    [...scopeArgs, "enable", UNIT_NAME],
  ];
  if (options.start ?? true) steps.push([...scopeArgs, file === "unchanged" ? "start" : "restart", UNIT_NAME]);
  /** @type {ServiceResult['systemctl']} */
  let systemctl = { ok: true, steps: [] };
  for (const args of steps) {
    const result = await runCommand("systemctl", args, { env });
    systemctl.steps.push(`systemctl ${args.join(" ")}`);
    if (result.code !== 0) {
      systemctl = {
        ok: false,
        steps: systemctl.steps,
        detail: commandFailure(result),
      };
      hints.push(`systemd is not usable here (${systemctl.detail}); start the daemon with \`vespiary daemon\` instead`);
      break;
    }
  }

  if (scope === "user") {
    const name = userInfo().username;
    const lingering = await stat(join("/var/lib/systemd/linger", name)).then(
      () => true,
      () => false,
    );
    if (!lingering) {
      hints.push(
        `user services stop when you log out; to keep Vespiary running, have an admin run: loginctl enable-linger ${name}`,
      );
    }
  }
  return { scope, path, unit, file, systemctl, hints };
}
