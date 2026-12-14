import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { CLI_ENTRY, systemdQuote } from "../core/shell.js";

export const UNIT_NAME = "vespiary.service";
/** The user deploy/systemd/vespiary-agent@.service runs jobs as, and the socket that starts it. */
export const AGENT_USER = "vespiary-agent";
export const AGENT_SOCKET_UNIT = "vespiary-agent.socket";
const AGENT_SERVICE_UNIT = "vespiary-agent@.service";
/**
 * What under VESPIARY_HOME a job never needs: the agent unit hides them even where one was created group-readable.
 * Two lists, as deploy/systemd/vespiary-agent@.service writes them: the key and the store, then the rest.
 */
const AGENT_HIDDEN = [
  ["master.key", "vespiary.db", "vespiary.db-wal", "vespiary.db-shm"],
  ["config.yaml", "run", "executor", "messaging", "backups", "files", "logs", "orchestrator", "accounts"],
];
/**
 * The daemon user's own dotfiles: its CLIs' logins and config, git's and the shell's. Under a umask of 0007 they are
 * created group-writable, and the daemon runs what they configure.
 */
const AGENT_HIDDEN_DOTFILES = [
  ".claude",
  ".claude.json",
  ".codex",
  ".grok",
  ".config",
  ".gitconfig",
  ".git-credentials",
  ".ssh",
  ".gnupg",
  ".npmrc",
  ".bashrc",
  ".profile",
];
/** Where the agent CLIs are installed: agents run them, and so does the daemon, as itself. */
const AGENT_READ_ONLY = [".local", ".opencode"];

/**
 * Environment= value quoting (the whole assignment in double quotes; `%` still needs doubling).
 * @param {string} name
 * @param {string} value
 */
function environmentLine(name, value) {
  const escaped = `${name}=${value}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `Environment="${escaped}"`;
}

/**
 * @typedef {object} UnitOptions
 * @property {'user' | 'system'} scope
 * @property {string} home                 VESPIARY_HOME
 * @property {string | null} [configFile]  only when it is not $VESPIARY_HOME/config.yaml
 * @property {string} [user]               system units: the account the daemon runs as
 * @property {string} [userHome]           that account's home (for PATH), default: the current user's
 * @property {string} [nodePath]           default: this Node binary
 * @property {string} [entry]              default: this package's bin/vespiary.js
 * @property {string} [path]               PATH for the daemon (agent CLIs, git, tmux)
 * @property {string | null} [agentUser]   system units: run jobs as this user (its launcher socket must be installed)
 */

/**
 * PATH the daemon (and the agents it launches) gets: Node's own directory first, then the usual per-user and system
 * bin directories, since systemd starts services with a minimal PATH.
 * @param {string} userHome
 * @param {string} nodePath
 */
export function defaultServicePath(userHome, nodePath) {
  return [
    ...new Set([
      dirname(nodePath),
      join(userHome, ".local", "bin"),
      join(userHome, ".opencode", "bin"),
      "/usr/local/sbin",
      "/usr/local/bin",
      "/usr/sbin",
      "/usr/bin",
      "/sbin",
      "/bin",
    ]),
  ].join(":");
}

const SANDBOX = [
  "NoNewPrivileges=yes",
  "ProtectSystem=full",
  "ProtectKernelTunables=yes",
  "ProtectKernelModules=yes",
  "ProtectControlGroups=yes",
  "ProtectClock=yes",
  "RestrictSUIDSGID=yes",
  "RestrictRealtime=yes",
  "LockPersonality=yes",
];

/**
 * Sandboxing for the system unit, which deploy/systemd/vespiary.service repeats. The user unit gets none: a user
 * manager cannot apply most of it.
 */
const SYSTEM_HARDENING = ["LimitNOFILE=65536", "", ...SANDBOX];

/**
 * Renders the unit. `KillMode=process` is deliberate: jobs and the tmux orchestrator are separate processes that must
 * survive a daemon stop or restart (they are reattached on start), so only the daemon's main process is signalled.
 * network-online.target exists only in the system manager; a user unit relies on the daemon's own retries.
 * @param {UnitOptions} options
 */
export function renderUnit(options) {
  const nodePath = options.nodePath ?? process.execPath;
  const entry = options.entry ?? CLI_ENTRY;
  const userHome = options.userHome ?? homedir();
  const exec = [nodePath, entry, "daemon"].map(systemdQuote).join(" ");
  const system = options.scope === "system";
  const agentUser = system ? (options.agentUser ?? null) : null;
  const lines = [
    "[Unit]",
    "Description=Vespiary agent orchestrator",
    "Documentation=https://github.com/ovflowd/vespiary/blob/main/docs/deployment/bare-metal.md",
    ...(system ? ["After=network-online.target", "Wants=network-online.target"] : []),
    "",
    "[Service]",
    "Type=simple",
    ...(system && options.user ? [`User=${options.user}`, `Group=${options.user}`] : []),
    environmentLine("VESPIARY_HOME", options.home),
    ...(options.configFile ? [environmentLine("VESPIARY_CONFIG", options.configFile)] : []),
    ...(system ? [environmentLine("HOME", userHome)] : []),
    environmentLine("PATH", options.path ?? defaultServicePath(userHome, nodePath)),
    environmentLine("NODE_ENV", "production"),
    ...(agentUser ? [environmentLine("VESPIARY_AGENT_USER", agentUser)] : []),
    ...(system ? ["WorkingDirectory=~"] : []),
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=30",
    "KillMode=process",
    "KillSignal=SIGTERM",
    agentUser ? "UMask=0007" : "UMask=0077",
    ...(system ? SYSTEM_HARDENING : []),
    "",
    "[Install]",
    `WantedBy=${system ? "multi-user.target" : "default.target"}`,
    "",
  ];
  return lines.join("\n");
}

/**
 * A path directive such as `InaccessiblePaths=` for names under `dir`, each optional (`-`: a missing one is skipped).
 * @param {string} directive
 * @param {string} dir
 * @param {string[]} names
 */
function pathsLine(directive, dir, names) {
  return `${directive}=${names.map((name) => systemdQuote(`-${join(dir, name)}`)).join(" ")}`;
}

/**
 * The agent launcher (deploy/systemd/vespiary-agent.socket and vespiary-agent@.service) for a system install: only the
 * daemon's user may connect (the agent user is in its group), and each connection starts one job's wrapper as the
 * agent user.
 * @param {{ home: string, user: string, group: string, userHome: string, nodePath?: string, entry?: string,
 *   path?: string }} options
 * @returns {Record<string, string>} unit file name → text
 */
export function renderAgentUnits(options) {
  const nodePath = options.nodePath ?? process.execPath;
  const entry = options.entry ?? CLI_ENTRY;
  const exec = [nodePath, entry, "exec-wrapper", "--socket"].map(systemdQuote).join(" ");
  const hidden = [
    ...AGENT_HIDDEN.map((names) => pathsLine("InaccessiblePaths", options.home, names)),
    pathsLine("InaccessiblePaths", options.userHome, AGENT_HIDDEN_DOTFILES),
    "InaccessiblePaths=-/run/vespiary-agent",
    pathsLine("ReadOnlyPaths", options.userHome, AGENT_READ_ONLY),
  ];
  const socket = [
    "[Unit]",
    "Description=Vespiary agent launcher (starts jobs as the agent user)",
    "Documentation=https://github.com/ovflowd/vespiary/blob/main/docs/security.md#agent-user",
    "",
    "[Socket]",
    "ListenStream=/run/vespiary-agent/launch.sock",
    `SocketUser=${options.user}`,
    `SocketGroup=${options.group}`,
    "SocketMode=0600",
    "DirectoryMode=0755",
    "Accept=yes",
    "MaxConnections=256",
    "",
    "[Install]",
    "WantedBy=sockets.target",
    "",
  ];
  const service = [
    "[Unit]",
    "Description=Vespiary job (as the agent user)",
    "Documentation=https://github.com/ovflowd/vespiary/blob/main/docs/security.md#agent-user",
    "CollectMode=inactive-or-failed",
    "",
    "[Service]",
    "Type=simple",
    `User=${AGENT_USER}`,
    `Group=${options.group}`,
    environmentLine("VESPIARY_HOME", options.home),
    environmentLine("PATH", options.path ?? defaultServicePath(options.userHome, nodePath)),
    environmentLine("NODE_ENV", "production"),
    `ExecStart=${exec}`,
    "StandardInput=socket",
    "StandardOutput=journal",
    "StandardError=journal",
    "UMask=0007",
    "KillMode=control-group",
    "TimeoutStopSec=30",
    "",
    ...SANDBOX.toSpliced(1, 0, "PrivateTmp=yes"),
    ...hidden,
    "",
  ];
  return { [AGENT_SOCKET_UNIT]: socket.join("\n"), [AGENT_SERVICE_UNIT]: service.join("\n") };
}

/**
 * @param {'user' | 'system'} scope
 * @param {NodeJS.ProcessEnv} env
 */
export function unitPath(scope, env) {
  if (scope === "system") return join("/etc/systemd/system", UNIT_NAME);
  const configHome = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(configHome, "systemd", "user", UNIT_NAME);
}
