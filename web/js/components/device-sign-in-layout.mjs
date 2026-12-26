import { html } from '../lib/html.mjs';
import { CopyValue } from './buttons/copy-value.mjs';
import { DeviceCode, QrCode, SIGN_IN_QR_ALT } from './qr-code.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * The steps available for a device sign-in, followed by any provider-specific
 * prompt or actions. Pairing can supply a QR code without a link.
 *
 * @param {{ status?: { label: string, text: string, tone: Tone }, url?: string | null,
 * live?: boolean, qr?: string | null, alt?: string, code?: string | null, children?: Markup }} props
 * - The current state, verification details and remaining controls
 * @returns {Markup} The sign-in column
 */
export const DeviceSignInLayout = ({
  live = true,
  status,
  url,
  qr,
  alt = SIGN_IN_QR_ALT,
  code,
  children,
}) =>
  html`<div
    class="stack device-sign-in"
    aria-live=${live ? 'polite' : undefined}
  >
    ${
      status
        ? html`<p class="device-status">
            <${Badge} tone=${status.tone}>${status.label}<//>
            ${status.text}
          </p>`
        : null
    }
    ${
      url
        ? html`<div>
            <p>Open this link${qr ? ' or scan its QR code' : ''}</p>
            <${CopyValue} value=${url} label="Copy link" link=${true} />
          </div>`
        : null
    }
    ${qr ? html`<${QrCode} svg=${qr} alt=${alt} />` : null}
    ${
      code
        ? html`<div>
            <p>Then enter this code</p>
            <${DeviceCode} code=${code} />
          </div>`
        : null
    }
    ${children}
  </div>`;
