import { ActionButton } from '../../components/buttons/action-button.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../../components/preference-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  checkPush,
  enrollPush,
  pushDevice,
  registerPush,
  stoppedMessage,
  stopPushOrWarn,
  stuckMessage,
} from '../../lib/push.mjs';
import { deviceLabel } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import {Markup} from '../../types.d.ts' */
/** @typedef {{id:string,label:string,broken:boolean}} Device */

const blocked =
  'Notifications are blocked. Allow notifications in your browser’s site settings and reload.';
const unsupported =
  'Notifications are unavailable in this browser or window. Try a regular window over HTTPS.';
const refused =
  'The push service did not accept the test. Try again later, or remove that browser and turn notifications on there again.';
/** @type {Record<string,string>} */
const messages = {
  stopped: stoppedMessage,
  stuck: stuckMessage,
  broken:
    'Delivery to this browser failed. Turn on notifications again to repair it.',
};

/** Keep remote devices manageable even where push is unavailable.
 * @param {AbortSignal} signal - Page lifetime
 * @returns {Promise<{devices:Device[],publicKey:string,reg?:ServiceWorkerRegistration,on?:boolean,message?:string}>} Settings
 */
async function load(signal) {
  const { devices = [], publicKey } = await api.get('/notifications/push', {
    signal,
  });
  const result = { devices, publicKey };
  if (
    !publicKey ||
    !navigator.serviceWorker ||
    !globalThis.PushManager ||
    !globalThis.Notification
  ) {
    return { ...result, message: unsupported };
  }
  if (Notification.permission === 'denied') {
    return { ...result, message: blocked };
  }
  try {
    const reg = await registerPush();
    const state = await checkPush();
    if (state === 'unknown') {
      return {
        ...result,
        message: 'Could not check this browser. Reload to try again.',
      };
    }
    return {
      ...result,
      reg,
      on: state === 'on' || state === 'stuck',
      message: messages[state],
    };
  } catch {
    return { ...result, message: unsupported };
  }
}

/** Send a content-free test to one of this person's devices.
 * @param {string} id - Device
 */
async function sendTest(id) {
  const { sent } = await api.post(
    `/notifications/push/${encodeURIComponent(id)}/test`
  );
  if (!sent) {
    throw new Error(refused);
  }
  toast('Test notification sent.', 'ok');
}

/** @param {{item:Device,remove:(id:string)=>Promise<void>,test:(id:string)=>Promise<void>}} props - Device actions
 * @returns {Markup} One subscription */
const DeviceRow = ({ item, remove, test }) => {
  const { id, label, broken } = item;
  const current = id === pushDevice() ? 'This browser' : undefined;
  return html`<${PreferenceRow}
    key=${id}
    label=${label}
    description=${broken ? 'Delivery failed' : current}
  >
    <${ActionButton}
      class="small"
      label=${`Send test to ${label}`}
      onClick=${() => test(id)}
      >Send test<//
    >
    <${ActionButton}
      class="small danger"
      label=${`Remove ${label}`}
      onClick=${() => remove(id)}
      >Remove<//
    >
  <//>`;
};

/** The card's actions. Each ends by loading what is true now.
 * @param {Awaited<ReturnType<typeof load>>} settings - What the card shows
 * @param {()=>Promise<void>} reload - Loads it again
 * @returns {{remove:(id:string)=>Promise<void>,test:(id:string)=>Promise<void>,toggle:()=>Promise<void>}} Actions
 */
const controls = ({ reg, on, publicKey }, reload) => {
  /** Stop here first: the server can be down, or another tab removed it.
   * @param {string} id - Device to remove */
  const remove = async id => {
    if (id === pushDevice()) {
      await stopPushOrWarn(reg);
    }
    try {
      await api.del(`/notifications/push/${encodeURIComponent(id)}`);
    } finally {
      await reload();
    }
  };
  /** Show a device that the test found gone or broken.
   * @param {string} id - Device to test */
  const test = async id => {
    try {
      await sendTest(id);
    } finally {
      await reload();
    }
  };
  /** No asynchronous preparation between the click and subscribe.
   * @returns {Promise<void>} Completion of the change */
  const toggle = async () => {
    if (!reg) {
      return;
    }
    if (on) {
      const current = pushDevice();
      if (current) {
        return remove(current);
      }
      await stopPushOrWarn(reg);
      return reload();
    }
    try {
      const sent = await enrollPush(reg, publicKey, deviceLabel());
      if (!sent) {
        throw new Error(refused);
      }
    } catch (caught) {
      if (Notification.permission !== 'denied') {
        throw caught;
      }
    } finally {
      // Stopping can remove the worker, and another click needs a new one.
      await reload();
    }
  };
  return { remove, test, toggle };
};

/** @returns {Markup} Enrollment and the signed-in person's devices */
export const BrowserPush = () => {
  const { data, error, reload } = useResource(load, []);
  if (!data) {
    return error
      ? html`<${ErrorNotice} error=${error} retry=${reload} />`
      : html`<${SkeletonCard}
          shape="form"
          label="Loading browser notifications"
        />`;
  }
  const { devices, reg, on, message, publicKey } = data;
  const { remove, test, toggle } = controls(data, reload);
  return html`<${PreferenceCard}
    title="This browser"
    description="Get notifications even when the dashboard is closed or your sign-in expires. Anyone who sees your lock screen can read the kind of news. Your browser’s push service sees when messages arrive."
  >
    <${ErrorNotice} error=${error} retry=${reload} />
    ${message && html`<p role="status">${message}</p>`}
    <div class="row">
      <${ActionButton} disabled=${!reg || !publicKey} onClick=${toggle}
        >${on ? 'Turn off notifications' : 'Turn on notifications'}<//
      >
    </div>
    <p class="muted small">
      Use a browser with Google, Mozilla, Apple or Microsoft push. On iPhone or
      iPad (16.4 or later), choose Add to Home Screen, open the app and sign in
      there.
    </p>
    ${devices.map(item => html`<${DeviceRow} key=${item.id} item=${item} remove=${remove} test=${test} />`)}
  <//> `;
};
