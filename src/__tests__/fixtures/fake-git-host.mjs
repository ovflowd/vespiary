/**
 * @typedef {object} FakeCall
 * @property {string} method - The HTTP method
 * @property {string} url - The full URL
 * @property {Record<string, string>} headers - The request headers
 * @property {any} body - The parsed JSON or form body
 */

/**
 * @typedef {object} FakeAnswer
 * @property {number} [status] - 200 by default
 * @property {unknown} [body] - Sent as JSON
 * @property {Record<string, string>} [headers] - Response headers
 */

/**
 * @typedef {(call: FakeCall) => FakeAnswer | Promise<FakeAnswer>} FakeRoute
 */

/**
 * Parses a request body: JSON, or form-encoded.
 *
 * @param {string | undefined} body - The body
 * @returns {any} The parsed body
 */
const parseBody = body => {
  if (!body) {
    return null;
  }

  try {
    return JSON.parse(body);
  } catch {
    return Object.fromEntries(new URLSearchParams(body));
  }
};

/**
 * A fake git host API: `fetch` answers from routes keyed by
 * `METHOD https://host/path` (no query), records every call, and answers 404
 * for anything else. No request leaves the process.
 *
 * @param {Record<string, FakeRoute | FakeAnswer>} routes - The answers
 * @returns {{ fetch: (url: string, init?: any) => Promise<Response>, calls: FakeCall[] }}
 * The fetch and the calls it saw
 */
export const createFakeHost = routes => {
  /** @type {FakeCall[]} */
  const calls = [];

  /**
   * Answers one request from the routes.
   *
   * @param {string} url - The URL
   * @param {any} [init] - Method, headers and body
   * @returns {Promise<Response>} The answer
   */
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const target = url.split('?')[0];
    const call = {
      method,
      url,
      headers: init.headers ?? {},
      body: parseBody(init.body),
    };
    calls.push(call);
    const route = routes[`${method} ${target}`];
    /** @type {FakeAnswer} */
    let answer = { status: 404, body: { message: 'Not Found' } };
    if (typeof route === 'function') {
      answer = await route(call);
    } else if (route) {
      answer = route;
    }

    return new Response(
      answer.status === 204 ? null : JSON.stringify(answer.body ?? {}),
      {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json', ...answer.headers },
      }
    );
  };

  return { fetch, calls };
};
