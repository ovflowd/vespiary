import { signal } from '@preact/signals';

/**
 * @typedef {object} Confirmation
 * @property {string[]} sentences - What would happen, as the server says it
 * @property {number} [minutes] - How long the confirmation will count
 * @property {Promise<boolean>} answer - Settles once the person decided
 * @property {(confirmed: boolean) => void} resolve - Settles it
 */

/**
 * The prompt for a passkey that is open, or null. `SudoHost` shows it.
 */
export const waitingConfirmation = signal(
  /** @type {Confirmation | null} */ (null)
);

/**
 * Asks the person to confirm something with their passkey. Requests refused
 * while the prompt is open join it, so it names everything it covers.
 *
 * @param {string} sentence - What would happen
 * @param {number} [minutes] - How long the confirmation will count
 * @returns {Promise<boolean>} True once confirmed, false when they declined
 */
export const askConfirmation = (sentence, minutes) => {
  const open = waitingConfirmation.value;

  if (open) {
    if (!open.sentences.includes(sentence)) {
      waitingConfirmation.value = {
        ...open,
        sentences: [...open.sentences, sentence],
      };
    }

    return open.answer;
  }

  /** @type {PromiseWithResolvers<boolean>} */
  const { promise, resolve } = Promise.withResolvers();

  waitingConfirmation.value = {
    sentences: [sentence],
    minutes,
    answer: promise,
    resolve,
  };

  return promise;
};

/**
 * Closes the prompt and tells every request that waits.
 *
 * @param {boolean} confirmed - Whether the passkey was used
 * @returns {void}
 */
export const settleConfirmation = confirmed => {
  const open = waitingConfirmation.value;

  waitingConfirmation.value = null;
  open?.resolve(confirmed);
};
