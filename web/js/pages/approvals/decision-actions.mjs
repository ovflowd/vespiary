import { useRef, useState } from 'preact/hooks';

import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { ChannelProposal } from '../../components/channels/channel-proposal.mjs';
import { ChecksProposal } from '../../components/checks-proposal.mjs';
import { confirmDismiss } from '../../components/decide-approval.mjs';
import { DecisionCard } from '../../components/decision-card.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Notice } from '../../components/notice.mjs';
import { pendingReviews, reviewExisting } from '../../components/terms.mjs';
import { api } from '../../lib/api.mjs';
import {
  actionDescription,
  opensOwnerDialog,
  optionLabel,
} from '../../lib/decision-options.mjs';
import { fallbackStore } from '../../lib/draft-store.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { changeOf, commitsOf, isQuoted } from '../../lib/landing-change.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { DraftSession } from '../../lib/use-draft-form.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ReplaceSecret } from '../accounts/account-dialogs.mjs';
import { SignIn } from '../accounts/sign-in/dialog.mjs';

/** @import { OpenOne } from '../../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { DecisionOption } from '../../lib/decision-options.mjs' */
/** @typedef {{account:any,resolve:(answer:boolean)=>void}} CredentialRequest */
/** @typedef {{action:NonNullable<DecisionOption['action']>,channels:any[],resolve:(answer:boolean)=>void}} ChannelRequest */

/**
 * @param {{dialog:CredentialRequest, done:(answer:boolean)=>void}} props - Human-only credential workflow
 * @returns {Markup} The dialog for renewing the account's credentials
 */
const CredentialDialog = ({ dialog, done }) => {
  const { account } = dialog;
  const login = account.authKind === 'cli_login' && canSignIn(account);
  /** Handle the owner's cancellation.
   * @returns {void} No value
   */
  const cancel = () => done(false);
  /** Handle the owner's credential update.
   * @returns {void} No value
   */
  const saved = () => done(true);

  return html`<${Modal}
    open=${true}
    title=${`Reauthorize ${account.label}`}
    onClose=${cancel}
  >
    ${
      login
        ? html`<${SignIn}
            account=${account}
            onDone=${saved}
            onClose=${cancel}
          />`
        : html`<${ReplaceSecret}
            account=${account}
            onDone=${saved}
            onCancel=${cancel}
          />`
    }
  <//>`;
};

/** Keeps a proposal apart from the draft of the person's own channel.
 * useDraftForm gives each form on the fallback store a private draft that is
 * never saved, as the decision may never be opened again. */
const proposalDraft = { scope: 'channel-proposal', store: fallbackStore };

/**
 * @param {{dialog:ChannelRequest, done:(answer:boolean)=>void}} props - The channel form as an agent filled it in
 * @returns {any} Markup for the channel dialog.
 */
const ChannelDialog = ({ dialog, done }) => {
  const { action } = dialog;
  const live = useResource(
    signal => api.get('/messaging/channels', { signal }),
    [],
    { events: ['settings.changed'] }
  );
  const channels = live.data?.channels ?? dialog.channels;
  // A channel removed meanwhile stays, so its form never adds a new one.
  const channel = [...channels, ...dialog.channels].find(
    item => item.id === action.channel
  );
  const title = channel
    ? `Change ${channel.label || channel.id}`
    : `Connect ${platformLabel(action.platform ?? '')}`;
  /**
   * Leave the decision open.
   *
   * @returns {void} Nothing; the dialog reports that it was left.
   */
  const cancel = () => done(false);
  /**
   * Answer the decision once the channel is saved.
   *
   * @returns {void} Nothing; the dialog reports that it was saved.
   */
  const saved = () => done(true);

  return html`<${Modal}
    open=${true}
    title=${title}
    onClose=${cancel}
    wide=${true}
  >
    <div class="stack">
      <${Notice} tone="warn" title="An agent filled in this form">
        <p>
          Check it before you save. Never use an account or token that an agent
          gave you.
        </p>
        <${ChannelProposal}
          action=${channel ? { ...action, current: channel } : { reason: action.reason }}
        />
      <//>
      <${DraftSession.Provider} value=${proposalDraft}>
        <${ChannelForm}
          channel=${channel}
          platform=${action.platform}
          existingIds=${channels.map((/** @type {any} */ item) => item.id)}
          proposal=${action.values}
          onDone=${saved}
          onCancel=${cancel}
        />
      <//>
    </div>
  <//>`;
};

const confirmLabels = new Map([
  ['land', 'Confirm with passkey'],
  ['add_checks', 'Add checks'],
]);

/** What the owner confirms. Nobody lands a change or accepts commands without
 * seeing them, even with the card closed.
 * @param {any} approval - The decision
 * @param {DecisionOption['action']} action - What the choice does
 * @param {string} text - Its effect and the owner's note
 * @returns {Markup | string} The dialog's body */
const confirmBody = (approval, action, text) => {
  if (action?.type === 'land') {
    return html`<div class="stack">
      <p class="data-string">${text}</p>
      <${LandingChange}
        change=${changeOf(approval)}
        commits=${commitsOf(approval)}
      />
    </div>`;
  }
  if (action?.type === 'add_checks') {
    return html`<div class="stack">
      <p>${text}</p>
      <${ChecksProposal} action=${action} />
    </div>`;
  }
  return text;
};

/** @param {any} approval - The decision
 * @param {DecisionOption} option - Selected option
 * @param {string} note - Note sent with the choice
 * @returns {Markup} Whether the reviewer confirmed the choice
 */
const confirmNoteAndChoice = (approval, option, note) => {
  const { action } = option;
  const effect = actionDescription(action) || option.consequence;
  const text = note.trim() ? `${effect}\n\nNote: ${note}` : effect;
  return confirmAction({
    title: optionLabel(option, isQuoted(approval)),
    body: confirmBody(approval, action, text),
    confirmLabel: confirmLabels.get(action?.type ?? '') ?? 'Confirm choice',
    danger: action?.type === 'cancel',
  });
};

/** @param {string} [changed] - The channel a proposal changes
 * @returns {Promise<any[]>} Every channel as it is now */
const currentChannels = async changed => {
  const { channels } = await api.get('/messaging/channels');
  if (
    changed &&
    !channels.some((/** @type {any} */ item) => item.id === changed)
  ) {
    throw new Error(`The channel ${changed} no longer exists.`);
  }
  return channels;
};

/** @param {{approval:any,option:DecisionOption,note:string,saved:boolean}} answer - Decision, the owner's choice, their note and whether they already completed its dialog
 * @param {(dialog:CredentialRequest|ChannelRequest)=>void} open - Open the owner's dialog
 * @returns {Promise<boolean>} Whether the choice passed confirmation and any
 * required reauthorization
 */
const confirmChoice = async ({ approval, option, note, saved }, open) => {
  const { action } = option;
  if (!opensOwnerDialog(action) || note.trim()) {
    const accepted = await confirmNoteAndChoice(approval, option, note);
    if (!accepted) {
      return false;
    }
  }
  if (action?.type === 'reauthorize') {
    const account = await api.get(
      `/accounts/${encodeURIComponent(action.connection ?? '')}`
    );
    return new Promise(resolve => open({ account, resolve }));
  }
  if (action?.type === 'connect_channel' && !saved) {
    const channels = await currentChannels(action.channel);
    return new Promise(resolve => open({ action, channels, resolve }));
  }
  if (action?.type === 'accept_terms') {
    const target = pendingReviews.value.find(
      item => item.id === action.integration
    );
    return target ? reviewExisting([target]) : true;
  }
  return true;
};

/**
 * @param {{approval:any, check?:Markup, onDone:()=>Promise<void>, list?:OpenOne, startOpen?:boolean}} props - Decision, refresh callback and where it stands
 * @returns {Markup} A decision card wired to submit the chosen option
 */
export const ChooseDecision = ({
  approval,
  check,
  onDone,
  list,
  startOpen,
}) => {
  const [dialog, setDialog] = useState(
    /** @type {CredentialRequest|ChannelRequest|null} */ (null)
  );
  // When the answer fails after the save, a retry must not connect it again.
  const saved = useRef(false);

  /** @param {DecisionOption} option - Selected option
   * @param {string} note - Owner's note
   * @returns {Promise<boolean>} Whether the selected decision was accepted
   */
  const choose = async (option, note) => {
    const accepted = await confirmChoice(
      { approval, option, note, saved: saved.current },
      setDialog
    );
    if (accepted) {
      await api.post(`/approvals/${encodeURIComponent(approval.ref)}/choose`, {
        option: option.label,
        note,
      });
      toast(`Decision ${approval.ref} answered.`, 'ok');
      await onDone();
    }
    return accepted;
  };

  /** Close the decision without choosing any of its options. */
  const dismiss = async () => {
    const accepted = await confirmDismiss(approval.ref);
    if (accepted) {
      await api.post(
        `/approvals/${encodeURIComponent(approval.ref)}/dismiss`,
        {}
      );
      toast(`Decision ${approval.ref} dismissed.`, 'ok');
      await onDone();
    }
  };

  /** @param {boolean} accepted - Whether the owner completed the credential dialog */
  const finish = accepted => {
    saved.current ||= accepted;
    dialog?.resolve(accepted);
    setDialog(null);
  };
  return html`<${DecisionCard}
      approval=${approval}
      check=${check}
      list=${list}
      startOpen=${startOpen}
      onChoose=${choose}
      onDismiss=${dismiss}
      denied=${isAdmin() ? null : 'Only owners and admins can answer decisions.'}
    />
    ${dialog && 'account' in dialog ? html`<${CredentialDialog} dialog=${dialog} done=${finish} />` : null}
    ${dialog && 'action' in dialog ? html`<${ChannelDialog} dialog=${dialog} done=${finish} />` : null}`;
};
