/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Calls the updates API and reads its optional JSON response.
 * @param {TestDaemon} daemon - Daemon serving the API
 * @param {string} path - API path
 * @param {unknown} [body] - Request payload
 * @param {string} [method] - HTTP method
 * @returns {Promise<{status: number, body: ReturnType<typeof JSON.parse> |
 * null}>}
 */
export const callUpdatesApi = async (
  daemon,
  path,
  body,
  method = body ? 'POST' : 'GET'
) => {
  const response = await daemon.adminFetch(`/api/v1${path}`, { method, body });
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : null };
};
