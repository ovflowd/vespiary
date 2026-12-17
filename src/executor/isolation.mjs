/**
 * Jobs can run as a user other than the daemon's (`executor.agentUser` in
 * config.yaml). The daemon cannot switch users itself, and giving it the
 * capabilities to do so would hand them to every process it starts. systemd
 * does it instead: `vespiary-agent.socket` accepts the daemon's connection and
 * starts one `vespiary-agent@.service` per connection as the agent user, whose
 * `exec-wrapper --socket` reads the launch request from that connection.
 */
import { on, once } from 'node:events';
import { createConnection, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';

import { unavailable } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import {
  AGENT_LINE_MAX_BYTES,
  AGENT_REQUEST_TIMEOUT_MS,
  COMMAND_PROBE_TIMEOUT_MS,
} from './constants.mjs';
import { probeGpu } from './gpu.mjs';
import { processStartTime } from './proc.mjs';
import { probeSandbox } from './sandbox-probe.mjs';
import { agentReplySchema, agentRequestSchema } from './schemas.mjs';
import { runExecWrapper } from './wrapper.mjs';

/** @import { AgentReply, AgentRequest, GpuProbe, SandboxProbe } from './types.d.ts' */

/**
 * Reads one newline-terminated line from a socket, decoding characters split
 * across chunks. The socket stays open for the reply.
 *
 * @param {Socket} socket - The connection
 * @returns {Promise<string>} The line, without its newline
 */
const readLine = async socket => {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let bytes = 0;

  for await (const [chunk] of on(socket, 'data', { close: ['end'] })) {
    bytes += chunk.length;
    buffer += decoder.write(chunk);

    const newline = buffer.indexOf('\n');

    if (newline !== -1) {
      return buffer.slice(0, newline);
    }

    if (bytes > AGENT_LINE_MAX_BYTES) {
      throw new Error('line too long');
    }
  }

  throw new Error('connection closed before a reply');
};

/**
 * Daemon side: asks the agent launcher to start a job's wrapper (or only to
 * report who it runs as).
 *
 * @param {string} socketPath - The agent launcher's socket
 * @param {AgentRequest} request - What to ask
 * @param {{ timeoutMs?: number }} [options] - How long to wait for the reply,
 * longer for a probe that runs a container
 * @returns {Promise<AgentReply>} Who the launcher runs as, and the wrapper's
 * pid
 */
export const requestAgent = async (socketPath, request, options = {}) => {
  const socket = createConnection(socketPath);
  socket.setTimeout(options.timeoutMs ?? AGENT_REQUEST_TIMEOUT_MS, () =>
    socket.destroy(new Error('no reply in time'))
  );

  try {
    await once(socket, 'connect');
    socket.write(`${JSON.stringify(request)}\n`);
    const line = await readLine(socket);

    return agentReplySchema.parse(JSON.parse(line));
  } catch (error) {
    throw unavailable(
      `agent launcher at ${socketPath}: ${/** @type {Error} */ (error).message}`,
      error
    );
  } finally {
    socket.destroy();
  }
};

/**
 * Sends the reply and closes the connection, whether or not the daemon is still
 * there to read it.
 *
 * @param {Socket} socket - The connection
 * @param {AgentReply} reply - The reply
 * @returns {Promise<void>}
 */
const sendReply = async (socket, reply) => {
  socket.end(`${JSON.stringify(reply)}\n`);

  try {
    await once(socket, 'finish');
  } catch {
    // The daemon treats a launch it got no reply to as failed and leaves a stop
    // request.
  }

  socket.destroy();
};

/**
 * Agent side: the instance systemd started for one connection (passed as `fd`).
 * Replies with this process's pid, then runs the job's wrapper, or exits after
 * a probe. A sandbox probe also runs bubblewrap first and a GPU probe a GPU
 * container, and adds how it went.
 *
 * @param {{ home: string, fd?: number }} options - Vespiary's home and the
 * connection's file descriptor
 * @returns {Promise<number>} The exit code
 */
export const serveAgentRequest = async ({ home, fd = 0 }) => {
  const socket = new Socket({ fd, readable: true, writable: true });
  const line = await readLine(socket);
  const request = agentRequestSchema.parse(JSON.parse(line));
  const startTime = await processStartTime(process.pid);
  /** @type {SandboxProbe | undefined} */
  let sandbox;
  if (request.op === 'sandbox') {
    sandbox = await probeSandbox(process.env);
  }

  /** @type {GpuProbe | undefined} */
  let gpu;
  if (request.op === 'gpu') {
    gpu = await probeGpu(process.env);
  }

  await sendReply(socket, {
    pid: process.pid,
    startTime,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    ...(sandbox ? { sandbox } : {}),
    ...(gpu ? { gpu } : {}),
  });

  if (request.op !== 'launch') {
    return 0;
  }

  return runExecWrapper({ jobId: request.jobId, home, env: request.env });
};

/**
 * The uid of a user name.
 *
 * @param {string} user - The user name
 * @returns {Promise<number | null>} The uid, or null when there is no such user
 */
export const userId = async user => {
  const result = await runCommand('id', ['-u', '--', user], {
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  const uid = Number(result.stdout.trim());

  return result.code === 0 && Number.isInteger(uid) ? uid : null;
};
