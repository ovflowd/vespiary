import { classes, html } from '../lib/html.mjs';
import { CopyCommand } from './buttons/copy-command.mjs';
import { Icon } from './icons.mjs';

/** @import { Ref } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * A native disclosure, optionally a card with a preview while closed.
 *
 * @param {{ label: Markup, icon?: string, card?: boolean, preview?: string, open?: boolean, hidden?: boolean, class?: string, boxRef?: Ref<HTMLDetailsElement>, command?: string, onToggle?: (event: Event & { currentTarget: HTMLDetailsElement }) => void, children?: Markup }} props - The summary, initial state and content
 * @returns {Markup} The disclosure
 */
export const Disclosure = ({
  label,
  icon,
  card,
  preview,
  open,
  hidden,
  class: extra,
  boxRef,
  command,
  onToggle,
  children,
}) =>
  html`<details
    ref=${boxRef}
    class=${classes('disclosure', card && 'card', extra)}
    open=${open}
    onToggle=${onToggle}
    hidden=${hidden}
  >
    <summary>
      ${icon ? html`<${Icon} name=${icon} />` : null}
      <span class="disclosure-label">${label}</span>
      <span class="disclosure-chevron"><${Icon} name="down" /></span>
      ${preview ? html`<span class="disclosure-preview">${preview}</span>` : null}
    </summary>
    <div class=${classes('disclosure-body', command && 'secret-once')}>
      ${command ? html`<code>${command}</code><${CopyCommand} command=${command} name="Copy command" />` : children}
    </div>
  </details>`;
