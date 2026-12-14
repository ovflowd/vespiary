import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { invalid, unavailable } from "../core/errors.js";
import { writeFileAtomic } from "../core/fs.js";
import { minimalEnv } from "../core/process.js";
import { CLI_ENTRY, shellJoin, shellQuote, systemdQuote } from "../core/shell.js";

const execFileAsync = promisify(execFile);

/**
 * Commit-signing custody (port of the legacy `setup-signer.sh`). The private key lives only in a directory owned by a
 * dedicated system user, which runs `vespiary signer serve`; agents and the daemon reach the signer through a unix
 * socket and get signatures back, never the key. ssh-agent cannot do this: it refuses clients of other uids.
 */

export const SIGNER_DEFAULTS = Object.freeze({
  user: "vespiary-signer",
  keyDir: "/var/lib/vespiary-signer",
  socket: "/run/vespiary-signer/sign.sock",
});
export const SIGNATURE_PREFIX = "-----BEGIN SSH SIGNATURE-----";
const MAX_BYTES = 20_000_000;
const SIGN_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT = 4;

/**
 * @typedef {object} SignerServer
 * @property {string} socket
 * @property {() => Promise<void>} close
 */

/**
 * Serves signatures over a unix socket: a client writes the bytes to sign and half-closes, the server answers with an
 * SSH signature in the `git` namespace (fixed: a client cannot pick another namespace) or closes without data on
 * failure. Who may connect is decided by the socket's mode and directory (Node cannot read peer credentials), so run
 * it as the signer user with the daemon's group (see `renderSignerUnit`).
 * @param {object} options
 * @param {string} [options.socket]
 * @param {string} [options.keyFile]         private key, readable only by the signer user
 * @param {number} [options.socketMode]      default rw for owner and group, so the daemon's group can connect
 * @param {string} [options.sshKeygen]
 * @param {number} [options.maxBytes]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.WritableStream} [options.stderr]   one line per failure, when no logger is given
 * @param {import('pino').Logger} [options.log]
 * @returns {Promise<SignerServer>}
 */
export async function serveSigner({
  socket: socketOption,
  keyFile = join(SIGNER_DEFAULTS.keyDir, "key"),
  socketMode = 0o660,
  sshKeygen = "ssh-keygen",
  maxBytes = MAX_BYTES,
  env = process.env,
  stderr,
  log,
}) {
  const socketPath = socketOption ?? env.VESPIARY_SIGNER_SOCKET ?? SIGNER_DEFAULTS.socket;
  /** @param {string} message @param {unknown} [error] */
  const warn = (message, error) => {
    if (log) log.warn({ err: error }, message);
    else stderr?.write(`vespiary signer: ${message}${error instanceof Error ? `: ${error.message}` : ""}\n`);
  };
  await stat(keyFile);
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o750 });
  await rm(socketPath, { force: true });
  let active = 0;

  /** @param {Buffer} data */
  const sign = async (data) => {
    const dir = await mkdtemp(join(tmpdir(), "vespiary-sign-"));
    try {
      const file = join(dir, "data");
      await writeFile(file, data, { mode: 0o600 });
      await execFileAsync(sshKeygen, ["-q", "-Y", "sign", "-n", "git", "-f", keyFile, file], {
        timeout: SIGN_TIMEOUT_MS,
        env: minimalEnv(process.env),
      });
      const signature = await readFile(`${file}.sig`);
      return signature;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.setTimeout(SIGN_TIMEOUT_MS, () => socket.destroy());
    if (active >= MAX_CONCURRENT) {
      socket.end();
      return;
    }
    active++;
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      active--;
    };
    socket.on("close", done);
    socket.on("error", () => {
      socket.destroy();
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        warn(`request of ${size} bytes is too large`);
        socket.destroy();
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", async () => {
      try {
        const signature = await sign(Buffer.concat(chunks));
        socket.end(signature);
      } catch (error) {
        warn("ssh-keygen failed", error);
        socket.end();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve(undefined);
    });
  });
  await chmod(socketPath, socketMode);
  log?.info({ socket: socketPath }, "signer listening");
  return {
    socket: socketPath,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
      }),
  };
}

/**
 * Sends a buffer to the signer and returns the signature.
 * @param {string} socketPath
 * @param {Buffer} data
 * @returns {Promise<Buffer>}
 */
export function requestSignature(socketPath, data) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    socket.setTimeout(SIGN_TIMEOUT_MS + 5000, () => {
      socket.destroy(new Error("signer timed out"));
    });
    socket.on("connect", () => {
      socket.end(data);
    });
    socket.on("data", (chunk) => {
      chunks.push(chunk);
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const signature = Buffer.concat(chunks);
      if (!signature.toString("latin1").startsWith(SIGNATURE_PREFIX)) {
        reject(unavailable(`signer at ${socketPath} returned no signature (is vespiary-signer running?)`));
        return;
      }
      resolve(signature);
    });
  });
}

/**
 * `vespiary sign`, used as git's `gpg.ssh.program`. `-Y sign` goes to the signer socket (`VESPIARY_SIGNER_SOCKET`) and
 * writes `<buffer>.sig` like ssh-keygen would; every other ssh-keygen operation (verify, find-principals,
 * check-novalidate) runs the real ssh-keygen, which needs no secret.
 * @param {object} options
 * @param {string[]} options.args         the arguments git passes (`-Y sign -n git -f <key> <buffer>`)
 * @param {string} [options.socket]
 * @param {string} [options.sshKeygen]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.WritableStream} [options.stderr]
 * @returns {Promise<number>} exit code
 */
export async function runSign({ args, socket, sshKeygen = "ssh-keygen", env = process.env, stderr = process.stderr }) {
  if (args[0] !== "-Y" || args[1] !== "sign") {
    return new Promise((resolve) => {
      const child = spawn(sshKeygen, args, { stdio: "inherit", env });
      child.on("error", (error) => {
        stderr.write(`vespiary sign: cannot run ${sshKeygen}: ${error.message}\n`);
        resolve(127);
      });
      child.on("close", (code, signal) => {
        resolve(code ?? (signal ? 128 : 1));
      });
    });
  }
  try {
    const buffer = args.at(-1);
    if (args.length < 3 || !buffer || buffer.startsWith("-")) throw invalid("missing the file to sign");
    if (args.includes("-n") && args[args.indexOf("-n") + 1] !== "git") {
      throw invalid("the signer only signs the git namespace");
    }
    const data = await readFile(buffer);
    const signature = await requestSignature(socket ?? env.VESPIARY_SIGNER_SOCKET ?? SIGNER_DEFAULTS.socket, data);
    await writeFile(`${buffer}.sig`, signature, { mode: 0o644 });
    return 0;
  } catch (error) {
    stderr.write(`vespiary sign: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Creates the signing key if missing (run as the signer user or root) and returns the public key. OpenSSH 8.2 needs
 * `key.pub` next to the key for `-Y sign`, so it is (re)derived when absent.
 * @param {{ keyDir?: string, comment?: string, sshKeygen?: string }} [options]
 * @returns {Promise<{ keyFile: string, publicKey: string, created: boolean }>}
 */
export async function ensureSigningKey(options = {}) {
  const keyDir = options.keyDir ?? SIGNER_DEFAULTS.keyDir;
  const sshKeygen = options.sshKeygen ?? "ssh-keygen";
  const keyFile = join(keyDir, "key");
  await mkdir(keyDir, { recursive: true, mode: 0o700 });
  let created = false;
  try {
    await stat(keyFile);
  } catch {
    await execFileAsync(
      sshKeygen,
      ["-q", "-t", "ed25519", "-N", "", "-C", options.comment ?? "vespiary commit signing", "-f", keyFile],
      { env: minimalEnv(process.env) },
    );
    created = true;
  }
  await chmod(keyFile, 0o600);
  let publicKey;
  try {
    publicKey = await readFile(`${keyFile}.pub`, "utf8");
  } catch {
    const { stdout } = await execFileAsync(sshKeygen, ["-y", "-f", keyFile], { env: minimalEnv(process.env) });
    publicKey = stdout;
    await writeFile(`${keyFile}.pub`, publicKey, { mode: 0o644 });
  }
  return { keyFile, publicKey: publicKey.trim(), created };
}

/**
 * `allowed_signers` line for `gpg.ssh.allowedSignersFile`, so `git log --show-signature` can verify.
 * @param {string} email
 * @param {string} publicKey
 */
export function allowedSignersLine(email, publicKey) {
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw invalid(`not an email address: ${email}`);
  return `${email} namespaces="git" ${publicKey.trim()}\n`;
}

/**
 * Writes the `gpg.ssh.program` wrapper: git runs that setting as one executable, so `vespiary sign` needs a file.
 * @param {{ path: string, socket?: string, nodePath?: string, cliPath?: string }} options
 */
export async function writeSignProgram({ path, socket, nodePath = process.execPath, cliPath = CLI_ENTRY }) {
  const command = shellJoin([nodePath, cliPath, "sign"]);
  const env = socket ? `VESPIARY_SIGNER_SOCKET=${shellQuote(socket)} ` : "";
  await writeFileAtomic(path, `#!/bin/sh\n${env}exec ${command} "$@"\n`, { mode: 0o755 });
  return path;
}

/**
 * git configuration (key, value pairs) that makes a repository sign through the signer. `signingKey` is a public key
 * file or, as git also accepts, the key itself prefixed with `key::`.
 * @param {{ program: string, signingKey: string, allowedSignersFile?: string }} options
 * @returns {[string, string][]}
 */
export function signerGitConfig({ program, signingKey, allowedSignersFile }) {
  return [
    ["gpg.format", "ssh"],
    ["gpg.ssh.program", program],
    ["user.signingkey", signingKey],
    ["commit.gpgsign", "true"],
    ["tag.gpgsign", "true"],
    ...(allowedSignersFile
      ? /** @type {[string, string][]} */ ([["gpg.ssh.allowedSignersFile", allowedSignersFile]])
      : []),
  ];
}

/**
 * systemd unit for the signer (Linux bare metal and VMs). The signer runs as its own user with the daemon's group, so
 * the socket (0660) is reachable by the daemon and its agents while the key directory (0700) is not.
 * @param {{ user?: string, group: string, keyDir?: string, socket?: string, nodePath?: string, cliPath?: string }} options
 */
export function renderSignerUnit(options) {
  const user = options.user ?? SIGNER_DEFAULTS.user;
  const keyDir = options.keyDir ?? SIGNER_DEFAULTS.keyDir;
  const socket = options.socket ?? SIGNER_DEFAULTS.socket;
  if (!/^[a-z_][a-z0-9_-]*$/.test(user) || !/^[a-z_][a-z0-9_-]*$/.test(options.group)) {
    throw invalid("user and group must be plain system account names");
  }
  if (!keyDir.startsWith("/var/lib/") || !socket.startsWith("/run/")) {
    throw invalid("the key directory must be under /var/lib and the socket under /run");
  }
  const exec = [options.nodePath ?? process.execPath, options.cliPath ?? CLI_ENTRY, "signer", "serve"];
  exec.push("--socket", socket, "--key", join(keyDir, "key"));
  return [
    "[Unit]",
    "Description=Vespiary commit signer (holds the signing key; agents only get signatures)",
    `ConditionPathExists=${join(keyDir, "key")}`,
    "",
    "[Service]",
    "Type=simple",
    `User=${user}`,
    `Group=${options.group}`,
    `ExecStart=${exec.map(systemdQuote).join(" ")}`,
    `StateDirectory=${keyDir.slice("/var/lib/".length)}`,
    "StateDirectoryMode=0700",
    `RuntimeDirectory=${dirname(socket).slice("/run/".length)}`,
    "RuntimeDirectoryMode=0750",
    "UMask=0077",
    "Restart=on-failure",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    "PrivateDevices=yes",
    "ProtectKernelTunables=yes",
    "ProtectControlGroups=yes",
    "RestrictAddressFamilies=AF_UNIX",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/**
 * Whether the signer answers on its socket, for `vespiary signer status` and the dashboard.
 * @param {{ socket?: string }} [options]
 */
export async function signerStatus(options = {}) {
  const socketPath = options.socket ?? SIGNER_DEFAULTS.socket;
  try {
    const info = await stat(socketPath);
    if (!info.isSocket()) return { socket: socketPath, reachable: false, detail: "not a socket" };
  } catch {
    return { socket: socketPath, reachable: false, detail: "socket missing (signer not running)" };
  }
  try {
    await requestSignature(socketPath, Buffer.from("vespiary signer status probe\n"));
    return { socket: socketPath, reachable: true, detail: "ok" };
  } catch (error) {
    return { socket: socketPath, reachable: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
