/** @typedef {{ method?: string, body?: unknown, headers?: Record<string, string> }} BrowserInit */
/** @typedef {(path: string, init?: BrowserInit) => Promise<Response>} BrowserFetch */
/** @typedef {(path: string, init?: BrowserInit) => Promise<{ status: number, body: any }>} BrowserJson */

/**
 * A tiny cookie-keeping client that behaves like the dashboard in a browser:
 * requests go to `http://localhost:<port>` (WebAuthn refuses IP addresses) and
 * carry the page's Origin, as fetch() does for every non-GET request.
 * @param {string} daemonUrl  http://127.0.0.1:<port>
 * @param {{ origin?: string }} [options]
 * @returns {{ base: string, origin: string, jar: Map<string, string>, setCookies: string[], fetch: BrowserFetch, json: BrowserJson }}
 */
export function createBrowser(daemonUrl, options = {}) {
  const base = daemonUrl.replace('127.0.0.1', 'localhost');
  const origin = options.origin ?? base;
  /** @type {Map<string, string>} */
  const jar = new Map();
  /** @type {string[]} */
  const setCookies = [];

  return {
    base,
    origin,
    jar,
    setCookies,
    /**
     * @param {string} path
     * @param
     * {{ method?: string, body?: unknown, headers?: Record<string, string> }}
     * [init]
     * @returns {Promise<Response>}
     */
    async fetch(path, init = {}) {
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
      /** @type {Record<string, string>} */
      const headers = { ...init.headers };
      if (method !== 'GET' && method !== 'HEAD' && !('origin' in headers)) {
        headers.origin = origin;
      }
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json';
      }
      if (jar.size > 0) {
        headers.cookie = [...jar]
          .map(([name, value]) => `${name}=${value}`)
          .join('; ');
      }
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      for (const line of response.headers.getSetCookie()) {
        setCookies.push(line);
        const [pair = ''] = line.split(';');
        const index = pair.indexOf('=');
        const name = pair.slice(0, index).trim();
        const value = pair.slice(index + 1).trim();
        if (
          value === '' ||
          /max-age=0/i.test(line) ||
          /expires=thu, 01 jan 1970/i.test(line)
        ) {
          jar.delete(name);
        } else {
          jar.set(name, value);
        }
      }
      return response;
    },
    /**
     * @param {string} path
     * @param
     * {{ method?: string, body?: unknown, headers?: Record<string, string> }}
     * [init]
     * @returns {Promise<{ status: number, body: any }>}
     */
    async json(path, init) {
      const response = await this.fetch(path, init);
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
  };
}

/** @typedef {ReturnType<typeof createBrowser>} TestBrowser */
