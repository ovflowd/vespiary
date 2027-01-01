/**
 * Jobs can run as a user other than the daemon's (`executor.agentUser` in
 * config.yaml). The daemon cannot switch users itself, and giving it the
 * capabilities to do so would hand them to every process it starts. systemd
 * does it instead: `vespiary-agent.socket` accepts the daemon's connection and
 * starts one `vespiary-agent@.service` per connection as the agent user, whose
 * `exec-wrapper --socket` reads the launch request from that connection.
 */
import { on, once } from 'node:events';
import { createConnection, isIP, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';

import { unavailable } from '#core/errors.mjs';
import { createPaths } from '#core/paths.mjs';
import { processStartTime } from '#core/proc.mjs';

import {
  AGENT_LINE_MAX_BYTES,
  AGENT_REQUEST_TIMEOUT_MS,
  LAUNCHER_ENV,
} from './constants.mjs';
import { probeGpu } from './gpu.mjs';
import { killGroup } from './job-group.mjs';
import { checkStart, launchProblem } from './launch-probe.mjs';
import { launcherIdentity } from './launcher-identity.mjs';
import { isPortRefused } from './port-probe.mjs';
import { clearReviews } from './review-scratch.mjs';
import { probeSandbox } from './sandbox-probe.mjs';
import { agentReplySchema, agentRequestSchema } from './schemas.mjs';

/** @import { AgentReply, AgentRequest } from './types.d.ts' */
/** @import { runExecWrapper } from './wrapper.mjs' */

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
 * @param {{ timeoutMs?: number, beforeStart?: (reply: AgentReply) => Promise<string | void> }} [options] - How long to wait for the reply,
 * longer for a probe that runs a container, and what comes before the start: it
 * may answer with the key the wrapper signs its status with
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
      const key = await options.beforeStart(reply);
      socket.end(key ? `start ${key}\n` : 'start\n');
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
 * Whether jobs are kept from the port of the daemon's API. systemd leaves out
 * the rule in the agent unit without a word where it was built without BPF, so
 * a process in that unit tries it.
 *
 * @param {string} socketPath - The agent launcher's socket
 * @param {string} url - Where the daemon listens
 * @param {{ timeoutMs?: number }} [options] - How long to wait for the answer
 * @returns {Promise<boolean | null>} Null when nobody could tell
 */
export const keepsPort = async (socketPath, url, options) => {
  const { hostname, port } = new URL(url);
  // vespiary.socket holds this one of the two for the name.
  const host =
    hostname === 'localhost' ? '127.0.0.1' : hostname.replaceAll(/[[\]]/g, '');
  if (!isIP(host)) {
    return null;
  }

  try {
    const { refused } = await requestAgent(
      socketPath,
      { op: 'port', host, port: Number(port || 80) },
      options
    );

    return refused ?? null;
  } catch {
    return null;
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
 * @returns {Promise<string | null>} The key for its status, empty when the
 * daemon sent none, or null when it must not start
 */
const grantLaunch = async (socket, request, reply) => {
  if (request.op === 'launch' && reply.problem) {
    await sendReply(socket, reply);

    return null;
  }
  if (request.op === 'launch' && request.holdForMemory) {
    socket.setTimeout(AGENT_REQUEST_TIMEOUT_MS, () => socket.destroy());
    socket.write(`${JSON.stringify(reply)}\n`);
    const answer = await readLine(socket);
    socket.end();
    const [word, key = ''] = answer.split(' ');

    return word === 'start' ? key : null;
  }
  await sendReply(socket, reply);

  return '';
};

/**
 * What a request wants to know about the agent unit and its user.
 *
 * @param {AgentRequest} request - Requested operation
 * @param {{ home: string, env: NodeJS.ProcessEnv, gpuProbe: typeof probeGpu }}
 * options - Vespiary's home, the launcher's own environment and the GPU probe
 * @returns {Promise<Pick<AgentReply, 'sandbox' | 'gpu' | 'refused' | 'check' |
 * 'problem' | 'identity'>>} How the probe went, or why the launch cannot start
 */
const runProbe = async (request, { home, env, gpuProbe }) => {
  switch (request.op) {
    case 'check': {
      const jobEnv = launcherEnv(request.env, env);
      const check = await checkStart(home, { ...request, env: jobEnv });
      return { check };
    }
    case 'launch': {
      const problem = await launchProblem(home, request.jobId);
      return problem ? { problem } : {};
    }
    case 'sandbox': {
      const sandbox = await probeSandbox(env);
      return { sandbox };
    }
    case 'gpu': {
      const gpu = await gpuProbe(env);
      return { gpu };
    }
    case 'identity': {
      const identity = await launcherIdentity(home, env);
      return { identity };
    }
    case 'port': {
      const refused = await isPortRefused(request);
      return { refused };
    }
    default:
      return {};
  }
};

/**
 * Agent side: the instance systemd started for one connection (passed as `fd`).
 * Replies with this process's pid, then runs the job's wrapper, or exits after
 * a probe. A sandbox probe also runs bubblewrap first, a GPU probe a GPU
 * container, and a port probe tries the port. Each adds how it went.
 *
 * @param {ServeOptions} options - Vespiary's home and the connection
 * @returns {Promise<number>} The exit code
 */
export const serveAgentRequest = async options => {
  const { home, fd = 0, env = process.env, run, gpuProbe = probeGpu } = options;
  const socket =
    options.socket ?? new Socket({ fd, readable: true, writable: true });
  const line = await readLine(socket);
  const request = agentRequestSchema.parse(JSON.parse(line));
  const startTime = await processStartTime(process.pid);
  if (request.op === 'clearReviews') {
    await clearReviews(
      createPaths(home).job(request.jobId).dir,
      request.attempt
    );
  }
  if (request.op === 'endJob') {
    await killGroup(request.group);
  }
  const found = await runProbe(request, { home, env, gpuProbe });

  const reply = {
    pid: process.pid,
    startTime,
    uid: process.getuid?.() ?? null,
    ...found,
  };
  const statusKey = await grantLaunch(socket, request, reply);
  if (request.op !== 'launch') {
    return 0;
  }
  if (statusKey === null) {
    return 1;
  }

  // Loaded only now: the daemon waits for the answer above, and beside many
  // busy jobs each bit of work before it takes long.
  const wrapper = await import('./wrapper.mjs');
  const start = run ?? wrapper.runExecWrapper;

  return start({
    jobId: request.jobId,
    home,
    env: launcherEnv(request.env, env),
    statusKey,
  });
};
