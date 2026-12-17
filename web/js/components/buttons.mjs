import { useState } from 'preact/hooks';

import { COPIED_MS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { toastError } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';
import { Spinner } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Button running an async action: disabled and aria-busy while it runs, errors
 * become a toast.
 *
 * @param
 * {{ onClick: () => Promise<unknown> | unknown, children: Markup, class?: string, label?: string, disabled?: boolean, title?: string }}
 * props - The action, content, classes, accessible label and tooltip
 * @returns {Markup} The button
 */
export const ActionButton = ({
  onClick,
  children,
  class: className,
  label,
  disabled,
  title,
}) => {
  const [busy, setBusy] = useState(false);
  /** Runs the action once, reporting a failure as a toast. */
  const run = async () => {
    setBusy(true);

    try {
      await onClick();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return html`<button
    type="button"
    class=${className}
    aria-label=${label}
    title=${title ?? label}
    disabled=${disabled || busy}
    aria-busy=${busy ? 'true' : undefined}
    onClick=${run}
  >
    ${busy ? html`<${Spinner} />` : null}${children}
  </button>`;
};

/**
 * The primary submit button of a form, with a spinner while it submits.
 *
 * @param
 * {{ busy: boolean, disabled?: boolean, icon?: Markup, children: Markup }}
 * props - Whether the form is submitting, whether it may submit, an icon shown
 * when idle, and the label
 * @returns {Markup} The button
 */
export const SubmitButton = ({ busy, disabled, icon, children }) =>
  html`<button
    type="submit"
    class="primary"
    disabled=${busy || disabled}
    aria-busy=${busy ? 'true' : undefined}
  >
    ${busy ? html`<${Spinner} />` : icon}${icon ? ' ' : null}${children}
  </button>`;

/**
 * Copies a text to the clipboard and says so for a moment.
 *
 * @param {{ text: string, label?: string }} props - What to copy and the button
 * text
 * @returns {Markup} The button
 */
export const CopyButton = ({ text, label = 'Copy' }) => {
  const [copied, setCopied] = useState(false);
  /** Copies the text, or explains that the browser refused. */
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      toastError(
        new Error(
          'The browser blocked the clipboard: select the text and copy it by hand.'
        )
      );
    }
  };

  return html`<button
    type="button"
    class="small"
    onClick=${copy}
    aria-live="polite"
  >
    <${Icon} name=${copied ? 'check' : 'copy'} />${copied ? 'Copied' : label}
  </button>`;
};

/**
 * A value to copy (a command, a code, a link) with a copy button beside it.
 * `link` shows a URL as a link that opens in a new tab, without handing the
 * page a window reference or this page's address.
 *
 * @param {{ value: string, label?: string, link?: boolean }} props - The
 * value, the button text, and whether the value is a link
 * @returns {Markup} The value and its button
 */
export const CopyValue = ({ value, label = 'Copy', link }) =>
  html`<div class="secret-once">
    ${
      link
        ? html`<a
            class="mono"
            href=${value}
            target="_blank"
            rel="noopener noreferrer"
            >${value}</a
          >`
        : html`<code>${value}</code>`
    }<${CopyButton} text=${value} label=${label} />
  </div>`;

/**
 * A value shown once (new API token, invite link): copy it now, it is not
 * retrievable later.
 *
 * @param {{ value: string, note?: string }} props - The value and the note
 * below it
 * @returns {Markup} The value with a copy button
 */
export const SecretOnce = ({
  value,
  note = 'Copy it now: it is not shown again.',
}) =>
  html`<div class="stack">
    <${CopyValue} value=${value} />
    <p class="muted small">${note}</p>
  </div>`;
