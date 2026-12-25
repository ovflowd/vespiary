import { useEffect, useRef, useState } from 'preact/hooks';

import { COPIED_MS } from '../lib/constants.mjs';
import { classes, html, wordsOf } from '../lib/html.mjs';
import { toastError } from '../lib/toast.mjs';
import { Icon } from './icons.mjs';
import { safeHref } from './markdown/urls.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { Spinner } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A button for something the signed-in person may not do: it stays in the
 * tab order, unlike a disabled one, so the keyboard reaches its tooltip, which
 * says why.
 *
 * @param
 * {{ reason: string, children: Markup, class?: string, label?: string }}
 * props - Why it is refused, the content, classes and accessible label
 * @returns {Markup} The button and its tooltip
 */
const DeniedButton = ({ reason, children, class: className, label }) =>
  html`<${Tooltip} content=${reason}>
    <button
      type="button"
      class=${className}
      aria-label=${label}
      aria-disabled="true"
    >
      ${children}
    </button>
  <//>`;

/**
 * What a button's tooltip adds to it. An icon button needs its name there,
 * one with words only a hint that says something else.
 *
 * @param {{ title?: string, label?: string, children: Markup, class?: string }} props
 * - The hint, the accessible name, the content and the classes
 * @returns {string | undefined} The text to show, if any
 */
const hintBeyond = ({ title, label, children, class: names = '' }) => {
  if (names.split(' ').includes('icon')) {
    return title ?? label;
  }
  const shown = wordsOf(children).toLowerCase();
  return title && !shown.startsWith(title.toLowerCase()) ? title : undefined;
};

/**
 * A held Enter repeats, and each repeat would press the button again: by then
 * it may stand for the row that took this one's place. Nothing is remembered
 * between keys, so no other press is ever dropped.
 *
 * @param {KeyboardEvent} event - A key going down on the button
 */
const oncePerPress = event => {
  if (event.repeat && event.key === 'Enter') {
    event.preventDefault();
  }
};

/**
 * Button running an async action: aria-busy and without effect while it runs,
 * errors become a toast. It is never `disabled` then: the browser would drop
 * the focus on it, and the keyboard would lose its place. A press that
 * arrives while it runs starts nothing, and a held Enter presses it once.
 * With `denied`, the signed-in person may not run it: the button says why in
 * a tooltip and does nothing.
 *
 * @param
 * {{ onClick: () => Promise<unknown> | unknown, children: Markup, class?: string, label?: string, disabled?: boolean, title?: string, opensDialog?: boolean, denied?: string | null }}
 * props - The action, content, classes, accessible label, tooltip, and why
 * the person may not run it
 * @returns {Markup} The button
 */
export const ActionButton = ({
  onClick,
  children,
  class: className,
  label,
  disabled,
  title,
  opensDialog,
  denied,
}) => {
  const [busy, setBusy] = useState(false);
  // The state is drawn a moment later than a repeated key arrives.
  const running = useRef(false);
  /** Runs the action once, reporting a failure as a toast. */
  const run = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setBusy(true);

    try {
      await onClick();
    } catch (error) {
      toastError(error);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  if (denied) {
    return html`<${DeniedButton}
      reason=${denied}
      class=${className}
      label=${label}
      >${children}<//
    >`;
  }

  const hint = hintBeyond({ title, label, children, class: className });
  return html`<${Tooltip} toggleOnClick=${false} content=${hint}>
    <button
      type="button"
      class=${className}
      aria-label=${label}
      disabled=${disabled && !busy}
      aria-haspopup=${opensDialog ? 'dialog' : undefined}
      aria-disabled=${busy ? 'true' : undefined}
      aria-busy=${busy ? 'true' : undefined}
      onClick=${run}
      onKeyDown=${oncePerPress}
    >
      ${busy ? html`<${Spinner} />` : null}${children}
    </button>
  <//>`;
};

/** An icon action with a matching tooltip and accessible name.
 * @param {{icon:string,label:string,onClick:()=>unknown}} props - Action and label */
export const IconActionButton = ({ icon, label, onClick }) =>
  html`<${ActionButton}
    class="small icon ghost"
    label=${label}
    onClick=${onClick}
    ><${Icon} name=${icon}
  /><//>`;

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
 * Copies a text to the clipboard, and says for a moment that it did. When the
 * browser refuses, a toast says to copy it by hand.
 *
 * @param {string | (() => string)} text - What to copy
 * @returns {[boolean, () => Promise<void>]} Whether it was just copied, and
 * the copy
 */
export const useCopy = text => {
  const [copied, setCopied] = useState(false);
  const timer = useRef(
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  /** Copies the text, or explains that the browser refused. */
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        typeof text === 'function' ? text() : text
      );
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      toastError(
        new Error(
          'The browser blocked the clipboard. Select the text and copy it yourself.'
        )
      );
    }
  };

  return [copied, copy];
};

/**
 * Copies a text to the clipboard and says so for a moment. `name` is the
 * accessible name when several buttons share one short label, so a screen
 * reader hears which value each copies; it starts with the label, so a
 * spoken command for the visible text still works. `compact` shows only the
 * icon, with the label in a tooltip and as the name, for a value set in a
 * line of text.
 *
 * @param {{ text: string | (() => string), label?: string, name?: string, compact?: boolean }}
 * props - What to copy, the button text, the accessible name when the text
 * is not enough, and whether to show the icon alone
 * @returns {Markup} The button
 */
export const CopyButton = ({ text, label = 'Copy', name, compact }) => {
  const [copied, copy] = useCopy(text);

  if (compact) {
    return html`<${IconButton}
      class="copy-compact"
      label=${copied ? 'Copied' : (name ?? label)}
      aria-live="polite"
      onClick=${copy}
      ><${Icon} name=${copied ? 'check' : 'copy'} /><span class="sr-only">
        ${copied ? 'Copied' : (name ?? label)}</span
      ><//
    >`;
  }

  return html`<button
    type="button"
    class="small"
    onClick=${copy}
    aria-live="polite"
    aria-label=${name && !copied ? name : undefined}
  >
    <${Icon} name=${copied ? 'check' : 'copy'} />${copied ? 'Copied' : label}
  </button>`;
};

/**
 * A command to copy, as an icon button that fits beside a badge in a table
 * cell. Its tooltip shows the command, so it is clear what lands on the
 * clipboard; screen readers hear `name` and then the command.
 *
 * @param {{ command: string, name: string }} props - The command, and the
 * button's accessible name, such as "Copy the install command for Ollama"
 * @returns {Markup} The button and its tooltip
 */
export const CopyCommand = ({ command, name }) => {
  const [copied, copy] = useCopy(command);

  return html`<${IconButton}
    label=${copied ? 'Copied' : name}
    class="copy-compact"
    description=${command}
    tooltip=${html`${copied ? 'Copied' : name}<br /><code>${command}</code>`}
    aria-live="polite"
    onClick=${copy}
    ><${Icon} name=${copied ? 'check' : 'copy'} /><span class="sr-only">
      ${copied ? 'Copied' : name}</span
    ><//
  >`;
};

/**
 * A value to copy (a command, a code, a link) with a copy button beside it.
 * `link` shows a URL as a link that opens in a new tab, without handing the
 * page a window reference or this page's address; one `safeHref` refuses,
 * such as a URL that would run script, stays plain text.
 *
 * @param
 * {{ value: string, label?: string, name?: string, link?: boolean }}
 * props - The value, the button text, its accessible name when the text is
 * not enough, and whether the value is a link
 * @returns {Markup} The value and its button
 */
export const CopyValue = ({ value, label = 'Copy', name, link }) => {
  const target = link ? safeHref(value ?? '') : null;

  return html`<div class="secret-once">
    ${
      target
        ? html`<${TruncatedText} text=${value}
            ><a
              class="mono"
              href=${target}
              target="_blank"
              rel="noopener noreferrer"
              >${value}</a
            ><//
          >`
        : html`<${TruncatedText} text=${value}><code>${value}</code><//>`
    }<${CopyButton} text=${value} label=${label} name=${name} />
  </div>`;
};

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
  note = 'Copy it now. It won’t be shown again.',
}) =>
  html`<div class="stack">
    <${CopyValue} value=${value} />
    <p class="muted small">${note}</p>
  </div>`;

/**
 * A square control with a tooltip that defaults to its accessible name.
 * @param {Omit<import('preact').ComponentProps<'button'>, 'class'> & {class?:string,label:string,icon?:string,bordered?:boolean,children?:Markup,tooltip?:Markup,description?:Markup,consumeEscape?:boolean,expanded?:boolean}} props - Icon and native button attributes
 * @returns {Markup} The button and its tooltip
 */
export const IconButton = ({
  label,
  icon,
  bordered,
  children,
  tooltip = label,
  description,
  consumeEscape,
  expanded,
  class: extra,
  ...button
}) =>
  html`<${Tooltip}
    content=${tooltip}
    description=${description}
    toggleOnClick=${false}
    consumeEscape=${consumeEscape}
  >
    <button
      type="button"
      ...${button}
      class=${classes('small icon', !bordered && 'ghost', extra)}
      aria-label=${label}
      aria-expanded=${expanded ?? button['aria-expanded']}
    >
      ${icon ? html`<${Icon} name=${icon} />` : children}
    </button>
  <//>`;
