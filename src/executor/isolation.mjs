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
import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';

import {
  AGENT_LINE_MAX_BYTES,
  AGENT_REQUEST_TIMEOUT_MS,
  COMMAND_PROBE_TIMEOUT_MS,
  LAUNCHER_ENV,
} from './constants.mjs';
import { probeGpu } from './gpu.mjs';
import { processStartTime } from './proc.mjs';
import { clearReviews } from './review-scratch.mjs';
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
 * @param {{ timeoutMs?: number, beforeStart?: (reply: AgentReply) => Promise<void> }} [options] - How long to wait for the reply,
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

    const reply = agentReplySchema.parse(JSON.parse(line));
    if (options.beforeStart) {
      await options.beforeStart(reply);
      socket.end('start\n');
      await once(socket, 'finish');
    }
    return reply;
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
 * The environment a job runs with under the agent launcher: the one the
 * daemon sent, with the agent unit's own `LAUNCHER_ENV` on top, so a drop-in
 * on `vespiary-agent@.service` (its `DOCKER_HOST`) reaches the job the way it
 * reaches `vespiary doctor`'s GPU probe.
 *
 * @param {Record<string, string>} requestEnv - The environment the daemon sent
 * @param {NodeJS.ProcessEnv} unitEnv - The launcher's own environment
 * @returns {Record<string, string>} The job's environment
 */
export const launcherEnv = (requestEnv, unitEnv) => {
  /** @type {Record<string, string>} */
  const env = { ...requestEnv };
  for (const name of LAUNCHER_ENV) {
    const value = unitEnv[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }

  return env;
};

/**
 * @typedef {object} ServeOptions
 * @property {string} home - Vespiary's home
 * @property {number} [fd] - The connection's file descriptor
 * @property {Socket} [socket] - The connection, for tests
 * @property {NodeJS.ProcessEnv} [env] - The launcher's own environment, for
 * tests
 * @property {typeof runExecWrapper} [run] - Runs the wrapper, for tests
 * @property {typeof probeGpu} [gpuProbe] - Runs the GPU probe, for tests
 */

/**
 * Hold provider startup until the daemon confirms the isolated cgroup limits.
 * @param {Socket} socket - Launcher connection
 * @param {AgentRequest} request - Requested operation
 * @param {AgentReply} reply - Wrapper identity
 */
const grantLaunch = async (socket, request, reply) => {
  if (request.op === 'launch' && request.holdForMemory) {
    socket.setTimeout(AGENT_REQUEST_TIMEOUT_MS, () => socket.destroy());
    socket.write(`${JSON.stringify(reply)}\n`);
    const answer = await readLine(socket);
    socket.end();
    if (answer !== 'start') {
      return false;
    }
  } else {
    await sendReply(socket, reply);
  }

  return true;
};

/**
 * Agent side: the instance systemd started for one connection (passed as `fd`).
 * Replies with this process's pid, then runs the job's wrapper, or exits after
 * a probe. A sandbox probe also runs bubblewrap first and a GPU probe a GPU
 * container, and adds how it went.
 *
 * @param {ServeOptions} options - Vespiary's home and the connection
 * @returns {Promise<number>} The exit code
 */
export const serveAgentRequest = async options => {
  const {
    home,
    fd = 0,
    env = process.env,
    run = runExecWrapper,
    gpuProbe = probeGpu,
  } = options;
  const socket =
    options.socket ?? new Socket({ fd, readable: true, writable: true });
  const line = await readLine(socket);
  const request = agentRequestSchema.parse(JSON.parse(line));
  const startTime = await processStartTime(process.pid);
  /** @type {SandboxProbe | undefined} */
  let sandbox;
  if (request.op === 'clearReviews') {
    await clearReviews(
      createPaths(home).job(request.jobId).dir,
      request.attempt
    );
  }
  if (request.op === 'sandbox') {
    sandbox = await probeSandbox(env);
  }

  /** @type {GpuProbe | undefined} */
  let gpu;
  if (request.op === 'gpu') {
    gpu = await gpuProbe(env);
  }

  const reply = {
    pid: process.pid,
    startTime,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    ...(sandbox ? { sandbox } : {}),
    ...(gpu ? { gpu } : {}),
  };
  const start = await grantLaunch(socket, request, reply);
  if (request.op !== 'launch') {
    return 0;
  }
  if (!start) {
    return 1;
  }

  return run({
    jobId: request.jobId,
    home,
    env: launcherEnv(request.env, env),
  });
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
