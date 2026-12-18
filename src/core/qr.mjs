import { toString as qrToString } from 'qrcode';
import { z } from 'zod';

import { conflict } from './errors.mjs';
import { isVendorUrl } from './net.mjs';

/** @import { VespiaryError } from './errors.mjs' */

/** How a QR code is drawn: SVG for the dashboard, text for a terminal. */
export const QR_FORMATS = /** @type {const} */ (['svg', 'terminal']);

/** @typedef {(typeof QR_FORMATS)[number]} QrFormat */

/** The query of a sign-in's QR code route: SVG unless a terminal asks. */
export const signInQrQuery = z.strictObject({
  format: z.enum(QR_FORMATS).default('svg'),
});

/**
 * @typedef {object} SignInQr
 * @property {string} url - The link the code holds
 * @property {string} [svg] - The code as SVG
 * @property {string} [terminal] - The code as text for a terminal
 */

/**
 * Draws a QR code here, so neither the dashboard nor the CLI needs an
 * encoder of its own.
 *
 * @param {string} text - What the code holds
 * @param {QrFormat} format - How to draw it
 * @returns {Promise<string>} The drawing
 */
export const drawQr = (text, format) =>
  format === 'svg'
    ? qrToString(text, { type: 'svg', margin: 2 })
    : qrToString(text, { type: 'terminal', small: true });

/**
 * @typedef {object} SignInLink
 * @property {string} url - The link a sign-in shows now
 * @property {readonly string[]} hosts - The hosts it must be on
 * @property {boolean} [exact] - Only those hosts on their own port, no
 * subdomain (see `isVendorUrl`)
 */

/**
 * The QR code of a sign-in's link, for a phone to open it. Only a link on the
 * vendor's own hosts is drawn: a code can't be read before it is scanned, so
 * it must never send a phone where the text beside it doesn't.
 *
 * @param {SignInLink} link - The sign-in's link and where it must point
 * @param {QrFormat} format - How to draw the code
 * @returns {Promise<SignInQr>} The link and its code
 * @throws {VespiaryError} E_CONFLICT for a link anywhere else, or one too
 * long for any QR code
 */
export const signInQr = async ({ url: link, hosts, exact }, format) => {
  const url = URL.parse(link);

  // The messages leave the link out: errors can end up in a log.
  if (!url || !isVendorUrl(url, hosts, { exact })) {
    throw conflict(
      `the sign-in's link is not on ${hosts.join(' or ')}: no QR code is drawn for it`
    );
  }

  let drawing;

  try {
    drawing = await drawQr(url.href, format);
  } catch {
    // The encoder refuses only what no QR code can hold: about 2300 bytes.
    throw conflict(
      `the sign-in's link is ${url.href.length} characters, too long for a QR code: open the link`
    );
  }

  return format === 'svg'
    ? { url: url.href, svg: drawing }
    : { url: url.href, terminal: drawing };
};
