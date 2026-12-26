import { useState } from 'preact/hooks';

import {
  actionDescription,
  DecisionCard,
  optionLabel,
} from '../../components/decision-card.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { pendingReviews, reviewExisting } from '../../components/terms.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { changeOf, commitsOf, isQuoted } from '../../lib/landing-change.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { signIn } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { ReplaceSecret } from '../accounts/account-dialogs.mjs';
import { SignIn } from '../accounts/sign-in/dialog.mjs';

/** @import { OpenOne } from '../../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { DecisionOption } from '../../components/decision-card.mjs' */
/** @typedef {{account:any,resolve:(answer:boolean)=>void}} CredentialRequest */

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

/** @param {any} approval - The decision
 * @param {DecisionOption} option - Selected option
 * @param {string} note - Note sent with the choice
 * @returns {Markup} Whether the reviewer confirmed the choice
 */
const confirmNoteAndChoice = (approval, option, note) => {
  const { action } = option;
  const landing = action?.type === 'land';
  const effect = actionDescription(action) || option.consequence;
  const text = note.trim() ? `${effect}\n\nNote: ${note}` : effect;
  return confirmAction({
    title: optionLabel(option, isQuoted(approval)),
    body: landing
      ? html`<div class="stack">
          <p class="data-string">${text}</p>
          <${LandingChange}
            change=${changeOf(approval)}
            commits=${commitsOf(approval)}
          />
        </div>`
      : text,
    confirmLabel: landing ? 'Confirm with passkey' : 'Confirm choice',
    danger: action?.type === 'cancel',
  });
};

/** @param {{approval:any,option:DecisionOption,note:string}} answer - Decision, the owner's choice and their note
 * @param {(dialog:CredentialRequest)=>void} open - Open the credential dialog
 * @returns {Promise<boolean>} Whether the choice passed confirmation and any
 * required reauthorization
 */
const confirmChoice = async ({ approval, option, note }, open) => {
  const { action } = option;
  const landing = action?.type === 'land';
  const separateDialog =
    action?.type === 'reauthorize' || action?.type === 'accept_terms';
  if (!separateDialog || note.trim()) {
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
  if (action?.type === 'accept_terms') {
    const target = pendingReviews.value.find(
      item => item.id === action.integration
    );
    return target ? reviewExisting([target]) : true;
  }
  if (landing) {
    await signIn();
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
    /** @type {CredentialRequest|null} */ (null)
  );

  /** @param {DecisionOption} option - Selected option
   * @param {string} note - Owner's note
   * @returns {Promise<boolean>} Whether the selected decision was accepted
   */
  const choose = async (option, note) => {
    const accepted = await confirmChoice({ approval, option, note }, setDialog);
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

  /** @param {boolean} accepted - Whether the owner completed the credential dialog */
  const finish = accepted => {
    dialog?.resolve(accepted);
    setDialog(null);
  };
  return html`<${DecisionCard}
      approval=${approval}
      check=${check}
      list=${list}
      startOpen=${startOpen}
      onChoose=${choose}
      denied=${isAdmin() ? null : 'Only owners and admins can answer decisions.'}
    />
    ${dialog ? html`<${CredentialDialog} dialog=${dialog} done=${finish} />` : null}`;
};
