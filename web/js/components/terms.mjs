import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { statement, termsFor } from '../lib/terms.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';

/** @param {string} kind - Service being connected */
export const reviewTerms = async kind => {
  const policy = termsFor(kind);
  const { challengeId } = await api.post('/integrations/terms/challenge', {
    kind,
  });
  const accepted = await confirmAction({
    title: `Review ${policy.name} terms`,
    body: html`<p>
        Check the current terms (version ${policy.version}). ${policy.notes}
      </p>
      ${policy.terms ? html`<a href=${policy.terms} target="_blank" rel="noopener noreferrer">Terms and policies</a>` : null}
      ${policy.guidance ? html` · <a href=${policy.guidance} target="_blank" rel="noopener noreferrer">Credential rules</a>` : null}
      ${policy.usage !== policy.terms ? html` · <a href=${policy.usage} target="_blank" rel="noopener noreferrer">Usage policy</a>` : null}`,
    checkbox: statement(policy),
    confirmLabel: 'Accept and continue',
  });
  if (!accepted) {
    throw new Error('Terms were not accepted.');
  }
  return { challengeId, accepted, termsVersion: policy.version };
};

/** @param {{item:any,reload:()=>void}} props - Integration and refresh */
export const TermsStatus = ({ item, reload }) => html`
  ${item.acceptance ? html`<p>Terms accepted by ${item.acceptance.person} on ${new Date(item.acceptance.at).toLocaleDateString()}</p>` : null}
  ${
    !item.acceptance && isAdmin()
      ? html`<p>
          Owner review needed.
          <${ActionButton}
            onClick=${async () => {
              const receipt = await reviewTerms(item.kind);
              await api.post(
                `/integrations/${encodeURIComponent(item.id)}/terms`,
                receipt
              );
              reload();
            }}
            >Review terms<//
          >
        </p>`
      : null
  }
`;
