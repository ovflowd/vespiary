/**
 * Whether a component has something to do: a newer version, or one already
 * on disk that waits for a restart.
 *
 * @param {{ state: string, restartPending?: boolean }} item - The component
 * @returns {boolean} True when it can be updated
 */
export const hasUpdate = item =>
  item.state === 'outdated' || item.restartPending === true;

/**
 * Whether the updates views list a component: something to update, or a tool
 * Vespiary needs that is not installed. An optional tool that is missing is
 * not reported at all, and a missing agent CLI is a choice, so both stay in
 * the node's full list only.
 *
 * @param {{ kind: string, state: string, restartPending?: boolean }} item - The
 * component
 * @returns {boolean} True when it is listed
 */
export const listedUpdate = item =>
  hasUpdate(item) || (item.state === 'missing' && item.kind === 'system');

/**
 * Whether a component's latest version could not be told: its lookup failed,
 * or it was installed in a way Vespiary cannot follow. A system tool of a
 * container image is not: the image's own update brings it. Such a component
 * may be out of date, so its node is never called up to date.
 *
 * @param {{ kind: string, state: string, install?: string }} item - The
 * component
 * @returns {boolean} True when its latest is unknown
 */
export const unchecked = item =>
  item.state === 'unknown' &&
  !(item.kind === 'system' && item.install === 'image');
