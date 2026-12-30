import { api, ApiError } from './api.mjs';
import { readPreference, writePreference } from './storage.mjs';

const scope = '/push/';
const device = 'vespiary.push';
export const stoppedMessage =
  'Notifications stopped on this browser. Turn them on again';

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

/** Start the fallback without delaying logout.
 * @param {ServiceWorkerRegistration} reg - Local registration
 */
async function unregister(reg) {
  try {
    await reg.unregister();
  } catch {
    // The browser may have disabled worker access.
  }
}

/** Stop delivery even if the vendor is unreachable. Bound the whole wait
 * so a stuck browser API cannot prevent logout.
 * @param {ServiceWorkerRegistration} [registration] - Already located worker
 * @param {PushSubscription|null} [subscription] - Exact subscription being checked or enrolled
 */
export async function stopPush(registration, subscription) {
  let reg = registration;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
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
  try {
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(reject, 3000);
    });
    await Promise.race([stop(), timeout]);
  } catch {
    if (reg) {
      void unregister(reg);
    }
  } finally {
    clearTimeout(timer);
    writePreference(device, null);
  }
}

/** On an inconclusive answer leave the subscription alone.
 * @returns {Promise<'on'|'off'|'stopped'|'unknown'>} Local delivery state
 */
export async function checkPush() {
  try {
    const reg = await existing();
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      const { mine } = await api.post('/notifications/push/check', {
        endpoint: sub.endpoint,
      });
      if (mine === true) {
        return 'on';
      }
      if (mine !== false) {
        return 'unknown';
      }
      await stopPush(reg, sub);
    } else if (!pushDevice()) {
      return 'off';
    }
    writePreference(device, null);
    return 'stopped';
  } catch {
    return 'unknown';
  }
}

/** Subscribe in the user gesture, before any asynchronous work.
 * @param {ServiceWorkerRegistration} reg - Active worker
 * @param {string} applicationServerKey - Installation's public key
 * @param {string} label - Device name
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
    throw error;
  }
  try {
    const { id } = await api.post('/notifications/push', {
      endpoint: sub.endpoint,
      keys: sub.toJSON().keys,
      label,
    });
    writePreference(device, id);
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
