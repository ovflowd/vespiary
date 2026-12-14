import { request } from "node:http";
import { Readable } from "node:stream";

/**
 * `fetch` over a unix socket (the global fetch cannot dial one without undici's Agent). Returns a real `Response`
 * whose body streams, so SSE works too.
 * @param {string} socketPath
 * @param {string} path            request path, e.g. `/api/v1/status`
 * @param {{ method?: string, headers?: Record<string, string>, body?: string | Uint8Array, signal?: AbortSignal }} [init]
 * @returns {Promise<Response>}
 */
export function socketFetch(socketPath, path, init = {}) {
  return new Promise((resolve, reject) => {
    /** @type {Record<string, string>} */
    const headers = { host: "localhost", ...init.headers };
    if (init.body !== undefined && !Object.keys(headers).some((name) => name.toLowerCase() === "content-length")) {
      headers["content-length"] = String(Buffer.byteLength(init.body));
    }
    const req = request({ socketPath, path, method: init.method ?? "GET", headers, signal: init.signal }, (res) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
      }
      const status = res.statusCode ?? 500;
      const nullBody = status === 204 || status === 304 || init.method === "HEAD";
      if (nullBody) res.resume();
      const body = nullBody ? null : /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(res));
      resolve(new Response(body, { status, statusText: res.statusMessage, headers: responseHeaders }));
    });
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
