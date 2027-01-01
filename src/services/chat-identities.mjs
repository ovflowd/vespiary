/**
 * The number in a WhatsApp address: of a private chat, or of whoever made a
 * group before its id stopped naming them.
 */
const NUMBER =
  /(?<!\d)\d{5,20}(?=(?::\d{1,4})?@(?:s\.whatsapp\.net|c\.us|lid)\b|-\d{5,20}@g\.us\b)/g;

/** What holds a chat, an account on a platform, or a message that names one. */
const HIDDEN = new Set([
  'chatId',
  'platformId',
  'messageId',
  'identities',
  'identityNames',
  'provenIdentities',
]);

/**
 * Data without the chat accounts of people: a private chat's id is its
 * person's phone number or user id, and a linked WhatsApp channel is
 * somebody's number.
 *
 * @template T
 * @param {T} value - JSON data
 * @returns {T} A copy with those fields null and numbers masked
 */
export const withoutChatIdentities = value => {
  if (typeof value === 'string') {
    return /** @type {T} */ (value.replaceAll(NUMBER, '…'));
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return /** @type {T} */ (value.map(withoutChatIdentities));
  }

  const data = /** @type {Record<string, unknown>} */ (value);

  return /** @type {T} */ (
    Object.fromEntries(
      Object.entries(data).map(([key, item]) => [
        key,
        HIDDEN.has(key) || (key === 'account' && data.platform === 'whatsapp')
          ? null
          : withoutChatIdentities(item),
      ])
    )
  );
};

/**
 * The data of an audit entry without the chat accounts of people, and without
 * the Git accounts they linked, which only owners see too. A change to a person
 * names the chat account as `id`, beside its platform.
 *
 * @param {string} action - The audited action
 * @param {Record<string, unknown>} data - Its data
 * @returns {Record<string, unknown>} A copy without them
 */
export const auditWithoutChatIdentities = (action, data) => {
  const clean = withoutChatIdentities(data);

  if (action === 'git.link.add') {
    return { host: clean.host };
  }

  return action.startsWith('person.') && Object.hasOwn(clean, 'platform')
    ? { ...clean, id: null }
    : clean;
};

/**
 * Entries of the audit log without the chat accounts of people.
 *
 * @template {{ action: string, data: unknown }} T
 * @param {T} entry - An audit entry
 * @returns {T} A copy without them
 */
export const auditEntryWithoutChatIdentities = entry => ({
  ...entry,
  data: auditWithoutChatIdentities(
    entry.action,
    /** @type {Record<string, unknown>} */ (entry.data)
  ),
});
