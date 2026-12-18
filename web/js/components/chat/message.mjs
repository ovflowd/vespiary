import { useRef, useState } from 'preact/hooks';

import { api, ApiError } from '../../lib/api.mjs';
import { bytes, clock, dateTime } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { classes, html } from '../../lib/html.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { decideApproval } from '../../pages/approvals/decide.mjs';
import { useApprovalFacts } from '../../pages/approvals/facts.mjs';
import { ApprovalCard } from '../approval-card.mjs';
import { Modal } from '../dialog.mjs';
import { Disclosure } from '../disclosure.mjs';
import { Icon } from '../icons.mjs';
import { Markdown } from '../markdown.mjs';
import { Loading } from '../ui.mjs';

/** @import { Decision } from '../approval-card.mjs' */
/** @import { ChatMessage, ChatPart, Markup } from '../../types.d.ts' */

/**
 * Where an upload is served.
 *
 * @param {string} id - The upload's id
 * @returns {string} Its URL
 */
export const uploadUrl = id =>
  `/api/v1/messaging/web/uploads/${encodeURIComponent(id)}`;

/**
 * An approval the message announces, as the Approvals page shows it, with
 * its decision buttons when the person may decide. One outside their
 * projects is not shown.
 *
 * @param {{ approval: any, reload: () => Promise<void> }} props - The
 * approval and what reloads it
 * @returns {Markup} The card
 */
const DecidableApproval = ({ approval, reload }) => {
  const writes =
    approval.kind === 'source.write' ? (approval.detail?.project ?? '') : '';
  const factsOf = useApprovalFacts([approval], writes);
  const facts = factsOf(approval);
  const status = useRef(/** @type {HTMLParagraphElement | null} */ (null));
  const [decided, setDecided] = useState('');

  /** @param {Decision} decision - The decision */
  const decide = async decision => {
    const done = await decideApproval(approval, decision, facts);
    if (!done) {
      return;
    }

    setDecided(decision === 'approve' ? 'Approved.' : 'Answered.');
    await reload();
    status.current?.focus();
  };

  return html`<div class="chat-approval">
    <${ApprovalCard}
      approval=${approval}
      facts=${facts}
      onDecide=${decide}
      denied=${deniedReason('approve', { name: facts.projectName ?? undefined })}
      withdraw=${isAdmin()}
    />
    <p class="sr-only" tabindex="-1" ref=${status} role="status">${decided}</p>
  </div>`;
};

/**
 * Loads an approval by its ref and shows it.
 *
 * @param {{ approvalRef: string }} props - The ref
 * @returns {Markup} The card, or why it is not shown
 */
const ApprovalPart = ({ approvalRef }) => {
  const approval = useResource(
    signal =>
      api.get(`/approvals/${encodeURIComponent(approvalRef)}`, { signal }),
    [approvalRef],
    { events: ['approval.*'] }
  );

  if (approval.error) {
    const gone =
      approval.error instanceof ApiError && approval.error.status === 404;

    return html`<p class="muted small">
      ${gone ? `Approval ${approvalRef} is not one you can see.` : approval.error.message}
    </p>`;
  }

  if (!approval.data) {
    return html`<${Loading} label="Loading the approval…" />`;
  }

  return html`<${DecidableApproval}
    approval=${approval.data}
    reload=${approval.reload}
  />`;
};

/**
 * A picture sent in the chat: a thumbnail that opens it full size.
 *
 * @param {{ part: ChatPart, src: string }} props - The image and its URL
 * @returns {Markup} The thumbnail and its dialog
 */
const ImagePart = ({ part, src }) => {
  const [open, setOpen] = useState(false);
  const name = part.name || 'Image';

  return html`<button
      type="button"
      class="chat-thumb"
      aria-label=${`Open ${name}`}
      onClick=${() => setOpen(true)}
    >
      <img src=${src} alt=${name} loading="lazy" />
    </button>
    <${Modal}
      open=${open}
      title=${name}
      onClose=${() => setOpen(false)}
      wide="full"
    >
      <img class="chat-full" src=${src} alt=${name} />
    <//>`;
};

/**
 * A file sent in the chat, as a download.
 *
 * @param {{ part: ChatPart, src: string }} props - The file and its URL
 * @returns {Markup} The chip
 */
const FilePart = ({ part, src }) =>
  html`<a class="chat-file" href=${src} download=${part.name || true}>
    <${Icon} name="download" />
    <span class="truncate">${part.name || 'File'}</span>
    ${part.size ? html`<span class="muted small">${bytes(part.size)}</span>` : null}
  </a>`;

/**
 * One part of a message, by its type.
 *
 * @param {{ part: ChatPart, uploadSrc: (id: string) => string }} props - The
 * part, and where uploads are served
 * @returns {Markup} What it shows
 */
const Part = ({ part, uploadSrc }) => {
  switch (part.type) {
    case 'image':
      return html`<${ImagePart}
        part=${part}
        src=${uploadSrc(part.uploadId ?? '')}
      />`;
    case 'file':
      return html`<${FilePart}
        part=${part}
        src=${uploadSrc(part.uploadId ?? '')}
      />`;
    case 'approval':
      return html`<${ApprovalPart} approvalRef=${part.ref ?? ''} />`;
    case 'request':
      return html`<a
        class="chat-link small"
        href=${href(`/requests/${encodeURIComponent(part.requestId ?? '')}`)}
        >Open the request</a
      >`;
    default:
      return null;
  }
};

/**
 * The text of a message: Markdown, or a collapsed group for progress lines.
 *
 * @param {{ message: ChatMessage }} props - The message
 * @returns {Markup} The text, or nothing without one
 */
const Body = ({ message }) => {
  if (!message.text) {
    return null;
  }

  if (message.kind === 'progress') {
    const lines = message.text.split('\n').filter(Boolean).length;

    return html`<${Disclosure}
      label=${lines === 1 ? '1 update' : `${lines} updates`}
    >
      <${Markdown} text=${message.text} />
    <//>`;
  }

  return html`<${Markdown} text=${message.text} />`;
};

/**
 * One message of the thread: who said it and when, its text and its parts.
 * The person's latest message says once Vespiary took it.
 *
 * @param
 * {{ message: ChatMessage, uploadSrc?: (id: string) => string, latest?: boolean }}
 * props - The message, where uploads are served, and whether it is the
 * person's latest
 * @returns {Markup} The list item
 */
export const ChatMessageItem = ({
  message,
  uploadSrc = uploadUrl,
  latest = false,
}) => {
  const mine = message.direction === 'in';
  const files = message.parts.filter(
    part => part.type === 'image' || part.type === 'file'
  );
  const rest = message.parts.filter(part => !files.includes(part));
  // The card says all the notice does, with the buttons.
  const card = rest.some(part => part.type === 'approval');

  return html`<li
    class=${classes('chat-message', mine ? 'mine' : 'theirs', message.kind === 'notice' && 'notice', card && 'with-card')}
  >
    <div class="chat-meta">
      <span class="chat-author">${mine ? 'You' : 'Vespiary'}</span>
      <time
        datetime=${new Date(message.createdAt).toISOString()}
        title=${dateTime(message.createdAt)}
        >${clock(message.createdAt)}</time
      >
      ${mine && latest && message.receivedAt ? html`<span class="chat-received"><${Icon} name="check" />Received</span>` : null}
    </div>
    <div class="chat-bubble">
      ${card ? null : html`<${Body} message=${message} />`}
      ${files.length > 0 ? html`<div class="chat-files">${files.map(part => html`<${Part} part=${part} uploadSrc=${uploadSrc} />`)}</div>` : null}
      ${rest.map(part => html`<${Part} part=${part} uploadSrc=${uploadSrc} />`)}
    </div>
  </li>`;
};
