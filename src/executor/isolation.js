import { createConnection, Socket } from "node:net";

import { z } from "zod";

import { unavailable } from "../core/errors.js";
import { runCommand } from "../core/process.js";
import { processStartTime } from "./proc.js";
import { runExecWrapper } from "./wrapper.js";

/**
 * Jobs can run as a user other than the daemon's (`executor.agentUser` in config.yaml). The daemon cannot switch
 * users itself, and giving it the capabilities to do so would hand them to every process it starts. systemd does it
 * instead: `vespiary-agent.socket` accepts the daemon's connection and starts one `vespiary-agent@.service` per
 * connection as the agent user, whose `exec-wrapper --socket` reads the launch request from that connection.
 */

export const DEFAULT_AGENT_SOCKET = "/run/vespiary-agent/launch.sock";
const MAX_LINE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("probe") }),
  z.strictObject({
    op: z.literal("launch"),
    jobId: z.string().min(1).max(128),
    env: z.record(z.string(), z.string()),
  }),
]);

const replySchema = z.strictObject({
  pid: z.number().int().positive(),
  startTime: z.number().int().nullable(),
  uid: z.number().int().nullable(),
});

/** @typedef {z.input<typeof requestSchema>} AgentRequest */
/** @typedef {z.output<typeof replySchema>} AgentReply */

/**
 * Reads one newline-terminated line from a socket.
 * @param {Socket} socket
 * @returns {Promise<string>}
 */
function readLine(socket) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (/** @type {Buffer} */ chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        done();
        resolve(buffer.slice(0, newline));
      } else if (buffer.length > MAX_LINE_BYTES) {
        done();
        reject(new Error("line too long"));
      }
    };
    const onEnd = () => {
      done();
      reject(new Error("connection closed before a reply"));
    };
    const onError = (/** @type {Error} */ error) => {
      done();
      reject(error);
    };
    const done = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("error", onError);
  });
}

/**
 * Daemon side: asks the agent launcher to start a job's wrapper (or only to report who it runs as).
 * @param {string} socketPath
 * @param {AgentRequest} request
 * @returns {Promise<AgentReply>}
 */
export async function requestAgent(socketPath, request) {
  const socket = createConnection(socketPath);
  socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy(new Error("no reply in time")));
  try {
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(`${JSON.stringify(request)}\n`);
    const line = await readLine(socket);
    return replySchema.parse(JSON.parse(line));
  } catch (error) {
    throw unavailable(`agent launcher at ${socketPath}: ${/** @type {Error} */ (error).message}`, error);
  } finally {
    socket.destroy();
  }
}

/**
 * Agent side: the instance systemd started for one connection (passed as `fd`). Replies with this process's pid, then
 * runs the job's wrapper, or exits after a probe.
 * @param {{ home: string, fd?: number }} options
 * @returns {Promise<number>} the exit code
 */
export async function serveAgentRequest({ home, fd = 0 }) {
  const socket = new Socket({ fd, readable: true, writable: true });
  const line = await readLine(socket);
  const request = requestSchema.parse(JSON.parse(line));
  const startTime = await processStartTime(process.pid);
  /** @type {AgentReply} */
  const reply = { pid: process.pid, startTime, uid: typeof process.getuid === "function" ? process.getuid() : null };
  await new Promise((resolve) => {
    socket.end(`${JSON.stringify(reply)}\n`, () => resolve(undefined));
  });
  socket.destroy();
  if (request.op === "probe") return 0;
  return runExecWrapper({ jobId: request.jobId, home, env: request.env });
}

/**
 * The uid of a user name, or null when there is no such user.
 * @param {string} user
 * @returns {Promise<number | null>}
 */
export async function userId(user) {
  const result = await runCommand("id", ["-u", "--", user], { timeoutMs: 5000 });
  const uid = Number(result.stdout.trim());
  return result.code === 0 && Number.isInteger(uid) ? uid : null;
}
