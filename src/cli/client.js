import { loadBootstrapConfig } from "../config/bootstrap.js";
import { ERROR_STATUS, invalid, unavailable, VespiaryError } from "../core/errors.js";
import { socketFetch } from "../core/socket-fetch.js";
import { readSecret } from "./input.js";

/** @import { Io, Output } from './io.js' */

/**
 * @typedef {{ kind: 'socket', socket: string } | { kind: 'http', url: string, token: string | null }} Target
 */

/**
 * @typedef {object} RequestOptions
 * @property {Record<string, string | number | boolean | string[] | undefined | null>} [query]
 * @property {unknown} [body]                 sent as JSON
 * @property {Record<string, string>} [headers]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {object} SseEvent
 * @property {string} event
 * @property {string | undefined} id
 * @property {string} data
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * @param {number} status
 * @returns {import('../core/errors.js').ErrorCode}
 */
function codeForStatus(status) {
  const entry = Object.entries(ERROR_STATUS).find(([, value]) => value === status);
  return /** @type {import('../core/errors.js').ErrorCode} */ (entry ? entry[0] : "E_INTERNAL");
}

/**
 * @param {Response} response
 * @param {string} what
 */
async function toError(response, what) {
  const text = await response.text();
  /** @type {any} */
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const code = body?.error?.code && body.error.code in ERROR_STATUS ? body.error.code : codeForStatus(response.status);
  let message = body?.error?.message ?? (text.trim() || `${response.status} ${response.statusText}`);
  const noRoute = !body?.error || String(body.error.message).startsWith("no route for ");
  if (response.status === 404 && noRoute) message = `${what}: not supported by this daemon (404)`;
  return new VespiaryError(code, message, { details: body?.error?.details });
}

/**
 * @param {RequestOptions['query']} query
 */
function queryString(query) {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === false) continue;
    for (const item of [value].flat()) params.append(key, String(item));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * Where to reach the daemon: `--url` / `VESPIARY_URL` (with `--token` / `VESPIARY_TOKEN`) for a remote node, else
 * the local unix socket (admin role, no token) from `--socket`, `VESPIARY_SOCKET` or the bootstrap config.
 * @param {{ url?: string, token?: string | true, socket?: string, home?: string, config?: string }} options
 * @param {{ io: Io, out: Output }} context
 * @returns {Promise<Target>}
 */
export async function resolveTarget(options, { io, out }) {
  const url = options.url ?? io.env.VESPIARY_URL;
  if (url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw invalid(`--url: not a URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalid("--url must be http(s)://");
    if (parsed.protocol === "http:" && !LOOPBACK.has(parsed.hostname)) {
      out.warn(`${parsed.origin} is plain http: the API token travels unencrypted; use https`);
    }
    let token = io.env.VESPIARY_TOKEN ?? null;
    if (options.token !== undefined) {
      token = await readSecret({ io, out, flag: "--token", value: options.token, label: "API token" });
    }
    return { kind: "http", url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`, token: token || null };
  }
  if (options.token !== undefined) out.warn("--token is only used with --url; the local socket needs no token");
  if (options.socket) return { kind: "socket", socket: options.socket };
  if (io.env.VESPIARY_SOCKET) return { kind: "socket", socket: io.env.VESPIARY_SOCKET };
  const config = await loadBootstrapConfig({ env: io.env, home: options.home, configFile: options.config });
  return { kind: "socket", socket: config.socket };
}

/** @param {Target} target */
function describe(target) {
  return target.kind === "socket" ? `unix socket ${target.socket}` : target.url;
}

/**
 * @param {unknown} error
 * @param {Target} target
 */
function connectionError(error, target) {
  const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? /** @type {any} */ (error)?.cause?.code;
  if (code === "EACCES") {
    return unavailable(`permission denied on ${describe(target)}: run as the user that owns the daemon`, error);
  }
  const hint =
    target.kind === "socket"
      ? "start it with `vespiary daemon` (or `systemctl --user start vespiary`), or pass --url for a remote node"
      : "check --url and that the daemon is running";
  return unavailable(`cannot reach the Vespiary daemon at ${describe(target)}: ${hint}`, error);
}

/**
 * Parses a `text/event-stream` body into events.
 * @param {ReadableStream<Uint8Array>} body
 * @yields {SseEvent}
 * @returns {AsyncGenerator<SseEvent>}
 */
export async function* parseSse(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  /** @type {string[]} */
  let data = [];
  let event = "message";
  /** @type {string | undefined} */
  let id;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line === "") {
        if (data.length > 0) yield { event, id, data: data.join("\n") };
        data = [];
        event = "message";
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id") id = value;
    }
  }
}

/**
 * Thin JSON client for `/api/v1` over the unix socket or HTTP(S).
 * @param {Target} target
 */
export function createClient(target) {
  /**
   * @param {string} method
   * @param {string} path   absolute path on the server, e.g. `/api/v1/status` or `/healthz`
   * @param {RequestOptions} [options]
   * @returns {Promise<Response>}
   */
  const send = async (method, path, options = {}) => {
    /** @type {Record<string, string>} */
    const headers = { accept: "application/json", ...options.headers };
    let body;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["content-type"] = "application/json";
    }
    const full = `${path}${queryString(options.query)}`;
    try {
      if (target.kind === "socket") {
        const response = await socketFetch(target.socket, full, { method, headers, body, signal: options.signal });
        return response;
      }
      if (target.token) headers.authorization = `Bearer ${target.token}`;
      const response = await fetch(`${target.url}${full}`, { method, headers, body, signal: options.signal });
      return response;
    } catch (error) {
      if (/** @type {Error} */ (error).name === "AbortError") throw error;
      throw connectionError(error, target);
    }
  };

  /**
   * @param {string} method
   * @param {string} path   relative to `/api/v1`
   * @param {RequestOptions} [options]
   * @returns {Promise<any>}
   */
  const request = async (method, path, options) => {
    const response = await send(method, `/api/v1${path}`, options);
    if (!response.ok) {
      const error = await toError(response, `${method} ${path}`);
      throw error;
    }
    if (response.status === 204) return null;
    const type = response.headers.get("content-type") ?? "";
    if (type.includes("json")) {
      const json = await response.json();
      return json;
    }
    const text = await response.text();
    return text;
  };

  return {
    target,
    describe: () => describe(target),
    send,
    request,
    /** @param {string} path @param {RequestOptions['query']} [query] */
    get: (path, query) => request("GET", path, { query }),
    /** @param {string} path @param {unknown} [body] @param {Omit<RequestOptions, 'body'>} [options] */
    post: (path, body, options) => request("POST", path, { ...options, body: body ?? {} }),
    /** @param {string} path @param {unknown} body @param {Omit<RequestOptions, 'body'>} [options] */
    patch: (path, body, options) => request("PATCH", path, { ...options, body }),
    /** @param {string} path @param {unknown} body @param {Omit<RequestOptions, 'body'>} [options] */
    put: (path, body, options) => request("PUT", path, { ...options, body }),
    /** @param {string} path */
    delete: (path) => request("DELETE", path),

    /** `GET /healthz` → true when the daemon answers. */
    async healthy() {
      const response = await send("GET", "/healthz");
      await response.body?.cancel();
      return response.ok;
    },

    /**
     * Opens an SSE stream under `/api/v1` and yields its events until the server ends it or `signal` aborts.
     * @param {string} path
     * @param {{ query?: RequestOptions['query'], signal?: AbortSignal }} [options]
     * @yields {SseEvent}
     * @returns {AsyncGenerator<SseEvent>}
     */
    async *stream(path, options = {}) {
      const response = await send("GET", `/api/v1${path}`, {
        query: options.query,
        headers: { accept: "text/event-stream" },
        signal: options.signal,
      });
      if (!response.ok) {
        const error = await toError(response, `GET ${path}`);
        throw error;
      }
      if (!response.body) return;
      try {
        yield* parseSse(response.body);
      } catch (error) {
        if (/** @type {Error} */ (error).name !== "AbortError" && !options.signal?.aborted) throw error;
      }
    },
  };
}

/** @typedef {ReturnType<typeof createClient>} Client */
