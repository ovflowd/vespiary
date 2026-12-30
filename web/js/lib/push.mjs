import { api, ApiError } from './api.mjs';
import { readPreference, writePreference } from './storage.mjs';
import { toast } from './toast.mjs';

const scope = '/push/';
const device = 'vespiary.push';
export const stoppedMessage =
  'Notifications stopped on this browser. Turn them on again';
export const stuckMessage =
  'Notifications are still on in this browser. Try again, or block them in the browser’s site settings.';
/** Held while a new subscription waits for its passkey, so that no other tab
 * takes it for a foreign one. */
const enrolling = 'vespiary.push';

/** Local hint for the device list. The server alone determines ownership.
 * @returns {string|null} Last enrollment ID
 */
export const pushDevice = () => readPreference(device);

/** Look up only our worker, never a broader registration.
 * @returns {Promise<ServiceWorkerRegistration|undefined>} Existing registration
 */
async function existing() {
  const reg = await navigator.serviceWorker?.getRegistration(scope);
  return reg && new URL(reg.scope).pathname === scope ? reg : undefined;
}

/** Check locally, including on the sign-in page.
 * @returns {Promise<boolean>} Whether this browser has a subscription
 */
export async function hasPush() {
  const reg = await existing();
  const subscription = await reg?.pushManager?.getSubscription();
  return Boolean(subscription);
}

/** Wait on this registration because the page is outside its scope.
 * @returns {Promise<ServiceWorkerRegistration>} An active registration
 */
export async function registerPush() {
  const reg = await navigator.serviceWorker.register('/push/worker.js', {
    scope,
    updateViaCache: 'none',
  });
  const worker = reg.active ?? reg.installing ?? reg.waiting;
  if (!worker) {
    throw new Error('The notification worker could not start.');
  }
  await new Promise((resolve, reject) => {
    /** A failed install must leave the button unavailable. */
    const changed = () => {
      if (worker.state === 'activated' && reg.active) {
        resolve(undefined);
      } else if (worker.state === 'redundant') {
        reject(new Error('The notification worker could not start.'));
      } else {
        return;
      }
      worker.removeEventListener('statechange', changed);
    };
    if (worker.state === 'activated' && reg.active) {
      resolve(undefined);
    } else {
      worker.addEventListener('statechange', changed);
      changed();
    }
  });
  return reg;
}

/** Close displayed notifications independently of the push service.
 * @param {ServiceWorkerRegistration} reg - Local registration
 */
async function closeShown(reg) {
  try {
    const shown = await reg.getNotifications();
    for (const notice of shown) {
      notice.close();
    }
  } catch {
    // A revoked permission can also prevent enumeration.
  }
}

/** Wait for a browser API that may never answer.
 * @template T
 * @param {number} ms - Longest wait
 * @param {Promise<T>} work - Running operation
 * @returns {Promise<T>} Its result, or a rejection when time is up
 */
async function within(ms, work) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(reject, ms);
  });
  try {
    const result = await Promise.race([work, timeout]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Fall back to removing the worker, which ends its subscription too.
 * @param {ServiceWorkerRegistration|undefined} reg - Local registration
 * @returns {Promise<boolean>} Whether the browser confirmed it
 */
async function unregister(reg) {
  if (!reg) {
    return false;
  }
  try {
    await within(1000, reg.unregister());
    return true;
  } catch {
    return false;
  }
}

/** Stop delivery even if the vendor is unreachable. Bound the whole wait
 * so a stuck browser API cannot prevent logout.
 * @param {ServiceWorkerRegistration} [registration] - Already located worker
 * @param {PushSubscription|null} [subscription] - Exact subscription being checked or enrolled
 * @returns {Promise<boolean>} Whether the browser confirmed that nothing arrives any more
 */
export async function stopPush(registration, subscription) {
  let reg = registration;
  /** Look up the worker before starting both local operations. */
  const stop = async () => {
    if (!reg) {
      reg = await existing();
    }
    if (!reg) {
      return;
    }
    const closing = closeShown(reg);
    let sub = subscription;
    if (!sub) {
      sub = await reg.pushManager?.getSubscription();
    }
    if (sub) {
      await sub.unsubscribe();
    }
    await closing;
  };
  let stopped = true;
  try {
    await within(3000, stop());
  } catch {
    stopped = await unregister(reg);
  }
  if (stopped) {
    writePreference(device, null);
  }
  return stopped;
}

/** Stop delivery here and say so when the browser did not.
 * @param {ServiceWorkerRegistration} [reg] - Already located worker
 * @returns {Promise<boolean>} Whether it stopped
 */
export async function stopPushOrWarn(reg) {
  const stopped = await stopPush(reg);
  if (!stopped) {
    toast(stuckMessage, 'danger');
  }
  return stopped;
}

/** Compare the local subscription with the server's record.
 * @param {boolean} eligible - Whether the server lets this person have push
 * @returns {Promise<'on'|'broken'|'off'|'stopped'|'stuck'|'unknown'>} Local delivery state
 */
async function compare(eligible) {
  const reg = await existing();
  const sub = await reg?.pushManager?.getSubscription();
  if (!sub) {
    const before = pushDevice();
    writePreference(device, null);
    return before ? 'stopped' : 'off';
  }
  let answer = { mine: false, id: '', broken: false };
  if (eligible) {
    answer = await api.post('/notifications/push/check', {
      endpoint: sub.endpoint,
    });
  }
  const { mine, id, broken } = answer;
  if (mine === true) {
    writePreference(device, id);
    return broken ? 'broken' : 'on';
  }
  if (mine !== false) {
    return 'unknown';
  }
  writePreference(device, null);
  const stopped = await stopPush(reg, sub);
  return stopped ? 'stopped' : 'stuck';
}

/** On an inconclusive answer leave the subscription alone.
 * @param {boolean} [eligible] - False for somebody the server refuses push:
 * a subscription here can only be somebody else's, or lost with their access
 * @returns {ReturnType<typeof compare>} Local delivery state
 */
export async function checkPush(eligible = true) {
  try {
    const state = await (navigator.locks
      ? navigator.locks.request(
          enrolling,
          { mode: 'shared', ifAvailable: true },
          lock => (lock ? compare(eligible) : 'unknown')
        )
      : compare(eligible));
    return state;
  } catch {
    return 'unknown';
  }
}

const subscribeErrors = new Map([
  [
    'NotAllowedError',
    'Notifications were not allowed. Click Turn on notifications again and choose Allow.',
  ],
  [
    'AbortError',
    'This browser could not reach its push service. Try again later or use another browser.',
  ],
]);

/** Subscribe in the user gesture, before any asynchronous work.
 * @param {ServiceWorkerRegistration} reg - Active worker
 * @param {string} applicationServerKey - Installation's public key
 * @param {string} label - Device name
 * @returns {Promise<boolean>} Whether the push service took the first message
 */
export async function enrollPush(reg, applicationServerKey, label) {
  let sub;
  try {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidStateError') {
      await stopPush(reg);
      throw new Error(
        'The notification key changed. Click Turn on notifications again.',
        { cause: error }
      );
    }
    const words =
      error instanceof Error ? subscribeErrors.get(error.name) : undefined;
    throw words ? new Error(words, { cause: error }) : error;
  }
  try {
    /** @returns {Promise<{id:string,sent:boolean}>} The new device */
    const enroll = () =>
      api.post('/notifications/push', {
        endpoint: sub.endpoint,
        keys: sub.toJSON().keys,
        label,
      });
    const { id, sent } = await (navigator.locks
      ? navigator.locks.request(enrolling, enroll)
      : enroll());
    writePreference(device, id);
    return sent;
  } catch (error) {
    await stopPush(reg, sub);
    if (error instanceof ApiError && error.status === 400) {
      throw new Error(
        'This browser may use an unsupported push service. Use a browser with Google, Mozilla, Apple or Microsoft push.',
        { cause: error }
      );
    }
    throw error;
  }
}
