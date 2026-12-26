/**
 * What removing a person takes with them, for the confirmation.
 *
 * @param {number} passkeys - How many passkeys they have
 * @param {boolean} me - Whether it is the signed-in person
 * @returns {string} The confirmation's text
 */
export const removalText = (passkeys, me) => {
  const whose = me ? 'your' : 'their';
  const who = me ? 'you' : 'they';
  const chat = `Vespiary then ignores messages from ${whose} chat accounts and deletes the Git accounts ${who} connected, and ${whose} API tokens stop working.`;

  if (passkeys === 0) {
    return chat;
  }

  const possessive = me ? 'Your' : 'Their';
  const which =
    passkeys === 1
      ? `${possessive} passkey is removed`
      : `${possessive} ${passkeys} passkeys are removed`;
  const after = me
    ? 'you’re signed out and can no longer sign in to the dashboard'
    : 'they can no longer sign in to the dashboard';

  return `${chat} ${which} too, so ${after}.`;
};
