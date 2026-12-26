import { useEffect, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { CopyButton } from './buttons/copy-button.mjs';

/** @import { Markup } from '../types.d.ts' */

/** What a sign-in's QR code holds, said to screen readers. */
export const SIGN_IN_QR_ALT =
  'QR code of the sign-in link. Scan it to open the link on a phone.';

/**
 * A QR code the daemon drew as SVG, on white so a phone can read it in either
 * theme. It only repeats something shown as text beside it, such as a link,
 * and `alt` says what it holds.
 *
 * @param {{ svg: string, alt: string }} props - The SVG, and what the code
 * holds
 * @returns {Markup} The code
 */
export const QrCode = ({ svg, alt }) =>
  html`<div class="qr">
    <img
      src=${`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
      alt=${alt}
    />
  </div>`;

/**
 * A code to type on another device, such as a sign-in's device code or a
 * pairing code: large and bold so it reads from across a desk, with its copy
 * button.
 *
 * @param {{ code: string, label?: string }} props - The code, and what the
 * copy button copies, for its accessible name
 * @returns {Markup} The code and its button
 */
export const DeviceCode = ({ code, label = 'code' }) =>
  html`<div class="device-code">
    <code>${code}</code>
    <${CopyButton} text=${code} label="Copy" name=${`Copy ${label} ${code}`} />
  </div>`;

/**
 * A link written as the daemon names the one it drew, so two spellings of one
 * link match.
 *
 * @param {string} link - The link
 * @returns {string | null} Its normal form, or null when it is none
 */
const hrefOf = link => (URL.canParse(link) ? new URL(link).href : null);

/**
 * The code to show beside a link: the one the daemon drew of that same link.
 * Between two polls it may have drawn a newer link than the one on screen,
 * and a code must never hold another link than the text beside it.
 *
 * @param {string | null} url - The link shown now, or null for none
 * @param {{ url: string, svg: string } | null} drawn - The last code drawn,
 * and the link the daemon said it holds
 * @returns {string | null} The code as SVG
 */
export const qrBeside = (url, drawn) =>
  url && drawn && drawn.url === hrefOf(url) ? drawn.svg : null;

/**
 * The QR code of a sign-in's link, from that sign-in's own QR route, fetched
 * again when the link changes. Null while it loads, when the daemon draws
 * none (a link off the vendor's hosts, a sign-in that just ended) and when it
 * drew another link (see `qrBeside`): the link and the code stay on screen
 * either way.
 *
 * @param {string | null} url - The link shown now, or null for none
 * @param {(signal: AbortSignal) => Promise<{ url: string, svg: string }>}
 * load - Fetches the link's code from the sign-in's QR route, as SVG
 * @returns {string | null} The code as SVG
 */
export const useQrCode = (url, load) => {
  const [drawn, setDrawn] = useState(
    /** @type {{ url: string, svg: string } | null} */ (null)
  );

  useEffect(() => {
    if (!url) {
      return undefined;
    }

    const controller = new AbortController();
    /** Fetches the code; without one, the link and the code are enough. */
    const fetchCode = async () => {
      try {
        const answer = await load(controller.signal);
        setDrawn({ url: answer.url, svg: answer.svg });
      } catch {
        // No QR code: the link is still there to open.
      }
    };
    void fetchCode();

    return () => controller.abort();
  }, [url]);

  return qrBeside(url, drawn);
};
