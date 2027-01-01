import { useLayoutEffect, useRef } from 'preact/hooks';

import { BulkTargets } from '../../components/bulk-confirmation.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { doubtsOf, shownName, spelledOut } from '../../lib/restore-text.mjs';

/** @import { ApiError } from '../../lib/api.mjs' */
/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{ what: string, name: string, to: string[] }} Credential */
/**
 * @typedef {{ list: string, credentials: Credential[], people: string[] }} Offer
 */
/** @typedef {{ key?: string }} Secret */

/**
 * @param {string} id - A backup this page's session may have uploaded
 * @param {Secret} secret - Its key, when it needs one
 * @returns {Promise<Offer | null>} What of it could stay, or null where nothing
 * is asked
 */
const readOffer = async (id, secret) => {
  const found = await api.post(
    `/backups/${encodeURIComponent(id)}/restore/credentials`,
    secret
  );

  return found.ask ? found : null;
};

/**
 * Restores a backup, or first brings the question whether its credentials stay.
 *
 * @param {{ id: string, secret: Secret, offer: Offer | null, keep: boolean }}
 * asked - The backup, its key, the list the person is looking at and their
 * answer to it
 * @returns {Promise<{ offer: Offer | null, refused?: string } | null>} What to
 * ask now, or null once Vespiary restarts
 */
export const restoreOrAsk = async ({ id, secret, offer, keep }) => {
  // The server offers only an upload, and only to the session that sent it.
  if (!offer && id.startsWith('upload-')) {
    const found = await readOffer(id, secret);

    if (found) {
      return { offer: found };
    }
  }

  const kept = keep ? offer?.list : undefined;

  try {
    await api.post(`/backups/${encodeURIComponent(id)}/restore`, {
      ...secret,
      ...(kept && { keepCredentials: kept }),
    });
  } catch (error) {
    const refusal = /** @type {ApiError} */ (error);

    if (!kept || refusal.status !== 409) {
      throw error;
    }

    const found = await readOffer(id, secret);

    if (found?.list === kept) {
      throw error;
    }

    return { offer: found, refused: refusal.message };
  }

  return null;
};

/**
 * @param {string} address - One place a credential can be sent to
 * @returns {Markup} It as text, never a link, and why to look closely
 */
const Address = address => {
  const doubts = doubtsOf(address);

  return html`<span class="keep-address mono">${spelledOut(address)}</span> ${
      doubts.length > 0 &&
      html`<span class="keep-doubt"
        >Look closely: it has ${doubts.join(', and ')}.</span
      >`
    }`;
};

/**
 * @param {Credential} credential - One that can stay
 * @returns {{ title: string, detail: Markup }} It, with every address whole
 */
const credentialItem = ({ what, name, to }) => ({
  title: shownName(`${what} ${name}`),
  detail: to.length ? html`${to.map(Address)}` : html`No address`,
});

/**
 * Those with an address to look at closely come first: at the end of a long
 * list nobody would see them before they answer.
 *
 * @param {{ credentials: Credential[] }} props - What could stay
 * @returns {Markup} The list
 */
const Credentials = ({ credentials }) => {
  const doubted = credentials.filter(({ to }) =>
    to.some(address => doubtsOf(address).length > 0)
  );
  const others = credentials.filter(found => !doubted.includes(found));

  return html`${
      doubted.length > 0 &&
      html`<p class="small keep-doubt" role="note">
        Addresses that can look like others are marked, and listed first.
      </p>`
    }
    <div class="keep-list">
      <${BulkTargets}
        heading="Credentials"
        items=${[...doubted, ...others].map(credentialItem)}
      />
    </div>`;
};

/**
 * @param {{ people: string[] }} props - The backup's other people
 * @returns {Markup} What becomes of them, and their names
 */
const People = ({ people }) =>
  html`<p class="small">
      These people of the backup come back without any role, right or passkey.
      You stay the owner.
    </p>
    <div class="keep-list keep-people">
      <${BulkTargets}
        heading="People"
        items=${people.map(name => ({ title: shownName(name) }))}
      />
    </div>`;

/**
 * Enter on the box would submit the form, and keeping takes its button.
 *
 * @param {KeyboardEvent} event - A key on the box
 * @returns {void}
 */
const notByEnter = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
  }
};

/**
 * Whether the backup's credentials stay on an empty installation. They do not
 * unless somebody ticks the box.
 *
 * @param {{ offer: Offer, keep: boolean,
 * onKeep: (keep: boolean) => void }} props - What could stay and the answer
 * @returns {Markup} The question
 */
export const KeepQuestion = ({ offer, keep, onKeep }) => {
  const { list, credentials, people } = offer;
  const intro = useRef(/** @type {HTMLParagraphElement | null} */ (null));

  // The button that was pressed is gone: a list is read from the question on.
  useLayoutEffect(() => {
    const title = intro.current?.closest('dialog')?.querySelector('h2');
    title?.focus();
  }, [list]);

  return html`<p class="small" ref=${intro}>
      This installation is empty, so the backup's passwords and tokens can stay.
      Whoever could edit this backup chose these addresses. What you keep stays
      off until you turn it on.
    </p>
    <${Credentials} credentials=${credentials} />
    ${people.length > 0 && html`<${People} people=${people} />`}
    <${CheckField}
      label="Keep these credentials"
      checked=${keep}
      onKeyDown=${notByEnter}
      onChange=${onKeep}
    />`;
};
