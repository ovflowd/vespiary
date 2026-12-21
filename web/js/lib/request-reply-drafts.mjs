const PREFIX = 'vespiary.request-reply-draft.';

/** @typedef {{ text: string, close: boolean }} ReplyDraftContent */

/**
 * @param {string} personId - Signed-in person
 * @param {string} requestId - Request being answered
 * @returns {string} This draft's session storage key
 */
export const requestReplyDraftKey = (personId, requestId) =>
  `${PREFIX}${encodeURIComponent(personId)}/${encodeURIComponent(requestId)}`;

/**
 * @param {string} key - This draft's session storage key
 * @returns {ReplyDraftContent | undefined} Saved editor contents
 */
export const loadRequestReplyDraft = key => {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof draft?.text === 'string' && typeof draft.close === 'boolean') {
      return draft;
    }
  } catch {
    // The in-memory editor remains available when storage is blocked.
  }
};

/**
 * @param {string} key - This draft's session storage key
 * @param {ReplyDraftContent} draft - Editor contents
 */
export const saveRequestReplyDraft = (key, { text, close }) => {
  try {
    if (text || close) {
      sessionStorage.setItem(key, JSON.stringify({ text, close }));
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // The in-memory editor remains available when storage is blocked.
  }
};

/** Removes request reply drafts belonging to this tab's session. */
export const clearRequestReplyDrafts = () => {
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(PREFIX)) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Storage can be blocked even when sign-out succeeds.
  }
};
