import { signal } from '@preact/signals';

/** @import { Signal } from '@preact/signals' */

/** @typedef {{ text: string, title: string }} Draft */
/** @typedef {{ personId: string, entries: Signal<Map<string, Draft>> }} Drafts */

const KEY = 'vespiary.request-drafts';
const EMPTY = { text: '', title: '' };
/**
 * @param {Draft} draft - Stored request fields
 * @returns {boolean} Whether the draft has a title or message body.
 */
const hasContent = draft => Boolean(draft.title || draft.text);

const active = signal(/** @type {Drafts | null} */ (null));
/** @type {Drafts | null} */
let retained = null;

/** @param {Drafts | null} drafts - Drafts to keep in this tab */
const save = drafts => {
  try {
    if (drafts?.entries.peek().size) {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({
          personId: drafts.personId,
          entries: [...drafts.entries.peek()],
        })
      );
    } else {
      sessionStorage.removeItem(KEY);
    }
  } catch {
    // The active tab can still keep drafts in memory if storage is unavailable.
  }
};

/**
 * Reads only drafts previously saved for this verified person.
 * @param {string} personId - The dashboard account ID
 * @returns {Map<string, Draft>} The person's stored drafts
 */
const restore = personId => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (stored?.personId === personId && Array.isArray(stored.entries)) {
      return new Map(
        /** @type {unknown[]} */ (stored.entries).filter(
          /**
           * Checks the shape stored by this dashboard.
           * @param {unknown} entry - Saved entry
           * @returns {entry is [string, Draft]} Whether the entry can be restored
           */
          entry =>
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            typeof entry[1]?.text === 'string' &&
            typeof entry[1].title === 'string'
        )
      );
    }
  } catch {
    // Storage can be blocked or contain data from a damaged session.
  }
  return new Map();
};

/** Drops drafts when their owner intentionally ends the session. */
export const clearRequestDrafts = () => {
  retained = null;
  active.value = null;
  save(null);
};

/**
 * Updates access to drafts after the server checks the session.
 * @param {string | null | undefined} personId - Verified person, null for a
 * session without a person, or undefined while signed out
 */
export const setRequestDraftOwner = personId => {
  if (personId === undefined) {
    active.value = null;
    return;
  }
  if (!personId) {
    clearRequestDrafts();
    return;
  }
  if (retained?.personId !== personId) {
    retained = { personId, entries: signal(restore(personId)) };
    save(retained);
  }
  active.value = retained;
};

/**
 * Reads and edits a draft in the verified person's current session.
 * @param {string} key - Composer or request-specific draft key
 * @returns {{ hasContent: boolean; setText: (text: string) => void; setTitle: (title: string) => void; setMessage: (text: string) => void; discard: () => void; text: string; title: string }} Retained request text and callbacks that edit or discard it.
 */
export const requestDraft = key => {
  const drafts = active.value;
  const draft = drafts?.entries.value.get(key);
  /** @param {Partial<Draft>} changes - Updated fields */
  const edit = changes => {
    if (!drafts || drafts !== retained) {
      return;
    }
    const entries = new Map(drafts.entries.peek());
    const next = { ...(entries.get(key) ?? EMPTY), ...changes };
    if (hasContent(next)) {
      entries.set(key, next);
    } else {
      entries.delete(key);
    }
    drafts.entries.value = entries;
    save(drafts);
  };
  /** Clear only the submitted version if the writer edits during a send. */
  const discard = () => {
    if (drafts?.entries.peek().get(key) === draft) {
      edit(EMPTY);
    }
  };
  /**
   * @param {string} text - Updated request or reply
   * @returns {void} No return value.
   */
  const setText = text => edit({ text });
  /**
   * @param {string} title - Updated request title
   * @returns {void} No return value.
   */
  const setTitle = title => edit({ title });
  /**
   * @param {string} text - Chat message including any request title
   * @returns {void} No return value.
   */
  const setMessage = text => edit({ text, title: '' });
  return {
    ...(draft ?? EMPTY),
    hasContent: hasContent(draft ?? EMPTY),
    setText,
    setTitle,
    setMessage,
    discard,
  };
};

/**
 * Resume a draft previously moved to the dock before starting a new request.
 * @returns {"migrated-chat" | "compose"} The storage key for the active composer draft.
 */
export const composerKey = () =>
  requestDraft('migrated-chat').hasContent ? 'migrated-chat' : 'compose';

/**
 * @param {string} ref - Decision reference
 * @returns {{ hasContent: boolean; setText: (text: string) => void; setTitle: (title: string) => void; setMessage: (text: string) => void; discard: () => void; text: string; title: string }} The retained note and edit controls for this approval.
 */
export const decisionDraft = ref => requestDraft(`approval:${ref}`);

/** Keep decisions with unsent notes open for individual submission.
 * @param {Map<string,string>} selection - Selected approval IDs and references
 * @returns {{ ids: string[]; skipped: { ref: string; reason: string }[] }} The eligible approval IDs and the number excluded from the action.
 */
export function partitionApprovalBatch(selection) {
  const ids = [];
  const skipped = [];
  for (const [id, ref] of selection) {
    if (decisionDraft(ref).text) {
      skipped.push({
        ref,
        reason: 'Submit or clear the unsent decision note first.',
      });
    } else {
      ids.push(id);
    }
  }
  return { ids, skipped };
}

/** @param {string|undefined} option - Named decision
 * @param {string[]} ids - Selected requests
 * @returns {string} A stable draft key for the option and selected approvals.
 */
export const batchDraftKey = (option, ids) =>
  `approval-batch:${option}:${ids.toSorted().join()}`;

/** Capture a shared decision note before sending the request.
 * @param {string|undefined} option - Named decision
 * @param {string[]} ids - Selected requests
 * @returns {{ key: string; note: string | undefined; complete: ({ decided, skipped }: { decided: string[]; skipped: { id: string }[] }) => void }} The captured approval note and a callback for acknowledging it.
 */
export function batchDraft(option, ids) {
  const key = batchDraftKey(option, ids);
  const submitted = requestDraft(key);
  const owner = active.value;
  /** @param {{decided:string[],skipped:{id:string}[]}} result - Bulk response */
  function complete({ decided, skipped }) {
    if (
      !option ||
      !decided.length ||
      !submitted.hasContent ||
      owner !== active.value
    ) {
      return;
    }
    if (skipped.length) {
      const retry = requestDraft(
        batchDraftKey(
          option,
          skipped.map(item => item.id)
        )
      );
      if (retry.hasContent) {
        return;
      }
      retry.setText(submitted.text);
    }
    submitted.discard();
  }
  return { key, note: option ? submitted.text.trim() : undefined, complete };
}
