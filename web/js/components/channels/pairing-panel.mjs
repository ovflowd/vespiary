import { useEffect, useState } from 'preact/hooks';

import { api, ApiError } from '../../lib/api.mjs';
import { PAIRING_POLL_MS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { subscribe } from '../../lib/live.mjs';
import { DeviceSignInLayout } from '../device-sign-in-layout.mjs';
import { FormActions } from '../fields/form-actions.mjs';
import { TextField } from '../fields/text-field.mjs';
import { Notice } from '../notice.mjs';
import { DeviceCode } from '../qr-code.mjs';
import { SkeletonCard } from '../skeleton.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Starts pairing and keeps the QR code fresh, polling and on status events,
 * until `signal` aborts or the person declines the passkey it needs: asking
 * again with every poll would leave no way out of the prompt.
 *
 * @param
 * {{ channelId: string, signal: AbortSignal, show: (pairing: any) => void, fail: (error: Error) => void }}
 * options - The channel, what stops it, and receivers of each pairing state and
 * error
 * @returns {() => void} Stops listening for status events
 */
export const followPairing = ({ channelId, signal, show, fail }) => {
  const path = encodeURIComponent(channelId);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let declined = false;
  signal.addEventListener('abort', () => clearTimeout(timer));

  /**
   * Runs one pairing request and reports its result, unless pairing stopped
   * meanwhile.
   *
   * @param {() => Promise<any>} load - The request
   * @returns {Promise<void>}
   */
  const report = async load => {
    try {
      const next = await load();
      if (!signal.aborted) {
        show(next);
      }
    } catch (caught) {
      declined = caught instanceof ApiError && caught.code === 'E_CONFIRM';

      if (!signal.aborted) {
        fail(/** @type {Error} */ (caught));
      }
    }
  };
  /** Schedules the next poll in place of any that waits, so one loop runs. */
  const later = () => {
    if (signal.aborted) {
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(() => void poll(), PAIRING_POLL_MS);
  };
  /** Fetches the current QR code, then schedules the next poll. */
  const poll = async () => {
    if (signal.aborted || declined) {
      return;
    }

    await report(() =>
      api.get(`/messaging/channels/${path}/qr?format=svg`, { signal })
    );
    later();
  };
  /** Starts pairing, then polls. */
  const start = async () => {
    await report(() =>
      api.post(`/messaging/channels/${path}/pair`, { format: 'svg' })
    );
    later();
  };

  void start();

  return subscribe('messaging.status', event => {
    const eventChannel = event.data?.channelId ?? event.subject?.id;
    if (eventChannel !== channelId || signal.aborted) {
      return;
    }

    if (event.data.status === 'connected') {
      show({ status: 'connected' });
    } else {
      clearTimeout(timer);
      void poll();
    }
  });
};

/**
 * The pairing state of a channel, followed while the component is mounted.
 *
 * @param {string} channelId - The WhatsApp channel
 * @param {(() => void) | undefined} onPaired - Called once it is connected
 * @returns
 * {{ info: any, error: Error | null, paired: boolean, setInfo: (info: any) => void, setError: (error: Error | null) => void }}
 * The latest pairing answer, the last error and whether it paired
 */
const usePairing = (channelId, onPaired) => {
  const [info, setInfo] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [paired, setPaired] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    /** @param {any} next - A pairing answer or a status change */
    const show = next => {
      setInfo(next);
      setError(null);

      if (next?.status === 'connected') {
        controller.abort();
        setPaired(true);
        onPaired?.();
      }
    };
    const unsubscribe = followPairing({
      channelId,
      signal: controller.signal,
      show,
      fail: setError,
    });

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [channelId]);

  return { info, error, paired, setInfo, setError };
};

/**
 * The pairing code, the QR code, or a waiting state.
 *
 * @param {{ info: any, error: Error | null }} props - The latest pairing answer
 * and the last error
 * @returns {Markup} What to scan or type
 */
const PairingCode = ({ info, error }) => {
  if (info?.code) {
    return html`<${Notice} title="Pairing code">
      <${DeviceCode} code=${info.code} label="pairing code" />
      <p class="small">
        On the phone: WhatsApp → Linked devices → Link a device → Link with
        phone number instead, and type this code.
      </p>
    <//>`;
  }

  if (info?.svg) {
    return html`<${DeviceSignInLayout}
      live=${false}
      status=${{ label: 'waiting', text: 'Scan with WhatsApp.', tone: 'info' }}
      qr=${info.svg}
      alt="WhatsApp pairing QR code: scan it from WhatsApp → Linked devices → Link a device"
    >
      <p class="muted small">
        On the phone you want to link, open Linked devices → Link a device. The
        QR code refreshes automatically.
      </p>
    <//>`;
  }

  return error
    ? null
    : html`<span class="sr-only">Waiting for a QR code…</span
        ><${SkeletonCard} class="qr" label="" />`;
};

/**
 * Asks for a pairing code by phone number, for phones that cannot scan.
 *
 * @param
 * {{ channelId: string, onCode: (pairing: any) => void, onError: (error: Error) => void }}
 * props - The channel and receivers of the answer and of an error
 * @returns {Markup} A button that turns into the phone form
 */
const PhoneLink = ({ channelId, onCode, onError }) => {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState('');

  /** @param {SubmitEvent} event - The phone form's submit */
  const requestCode = async event => {
    event.preventDefault();

    try {
      const pairing = await api.post(
        `/messaging/channels/${encodeURIComponent(channelId)}/pair`,
        { phone: phone.trim(), format: 'svg' }
      );
      onCode(pairing);
    } catch (caught) {
      onError(/** @type {Error} */ (caught));
    }
  };

  if (!open) {
    return html`<button
      type="button"
      class="ghost small"
      onClick=${() => setOpen(true)}
    >
      Can't scan? Link with a phone number
    </button>`;
  }

  return html`<form class="stack" onSubmit=${requestCode}>
    <${TextField}
      label="Phone number, with country code"
      value=${phone}
      onInput=${setPhone}
      placeholder="+49 151 2345678"
      type="tel"
    />
    <${FormActions}>
      <button type="submit" disabled=${!phone.trim()}>Get a code</button>
    <//>
  </form>`;
};

/**
 * Live WhatsApp pairing: starts pairing, shows the QR code (rendered as SVG by
 * the API) as the platform rotates it, until the channel reports `connected`.
 * Alternatively links by phone number with an 8-character code.
 *
 * @param {{ channelId: string, onPaired?: () => void }} props - The WhatsApp
 * channel, and what to do once paired
 * @returns {Markup} The pairing panel
 */
export const PairingPanel = ({ channelId, onPaired }) => {
  const { info, error, paired, setInfo, setError } = usePairing(
    channelId,
    onPaired
  );

  /** @param {any} pairing - The answer with the pairing code */
  const showCode = pairing => {
    setInfo(pairing);
    setError(null);
  };

  return html`<div class="stack device-dialog">
    <${ErrorNotice} error=${error} title="Pairing is not available" />
    <div class="stack" aria-live="polite">
      ${
        paired
          ? html`<${DeviceSignInLayout}
              live=${false}
              status=${{ label: 'Paired', text: 'WhatsApp is linked.', tone: 'ok' }}
            >
              <p>Pick the group next.</p>
            <//>`
          : html`<${PairingCode} info=${info} error=${error} />`
      }
    </div>
    ${
      paired
        ? null
        : html`<${PhoneLink}
            channelId=${channelId}
            onCode=${showCode}
            onError=${setError}
          />`
    }
  </div>`;
};
