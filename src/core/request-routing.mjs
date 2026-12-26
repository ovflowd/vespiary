const npmInstall =
  /\bnpm\s+ci\b|\b(?:public npm|npm public) registry\b|\bregistry\.npmjs\.org\b/i;
const protectedSubject =
  /\b(?:credentials?|passwords?|secrets?|api[ -]keys?|(?:access |deploy |auth |registry )?tokens?(?![ \t]*=|[ \t]+(?:usage|count|budget|limits?)\b)|terms(?: of (?:use|service))?|licen[cs]e agreements?|private registry)\b/i;
const privilegedAction =
  /\b(?:sudo|bypass|disable|approve|authori[sz]e|grant|sign in|log in|publish|upload|deploy|push|merge|delete|install globally)\b/i;
const permission =
  /\b(?:permission|approval|allowed|may I|am I allowed|(?:get|request|need) (?:read |write |network )?access|can I(?! (?:get|see|have)\b))\b/i;
const asks =
  /\?|\b(?:need|request(?:ing)?|please|provide|share|accept|agree)\b/i;

/** Recognize questions about installing lockfile dependencies from public npm.
 * @param {string} text - Request text
 * @returns {boolean}
 * Whether the text is eligible for the registry-policy shortcut.
 */
export const asksRegistryPolicy = text =>
  text.length <= 1000 &&
  text.split('?').length <= 2 &&
  npmInstall.test(text) &&
  !protectedSubject.test(text) &&
  !privilegedAction.test(text) &&
  !/\b(?:npm\s+(?:install|add|exec|login|config|publish|run)|network access to|other registr(?:y|ies))\b/i.test(
    text
  );

/**
 * @param {string} text - Full request
 * @param {string} [title] - Optional subject, sometimes generated from the text
 * @returns {string}
 * The request text, prefixed with its title if needed to identify the subject.
 */
const subjectOf = (text, title) =>
  title && !text.startsWith(title.replace(/\.\.\.$/, ''))
    ? `${title}\n${text}`
    : text;

/**
 * Text that others wrote can come as a JSON string (`quoteData`), whose escapes
 * hide where a word starts, so it is read with and without them.
 *
 * @param {string} text - The subject
 * @returns {string} The subject, and once more without escapes if it has any
 */
const withoutEscapes = text => {
  const plain = text.replaceAll(/\\(?:[bfnrt]|u[\da-f]{4})/gi, ' ');

  return plain === text ? text : `${text}\n${plain}`;
};

/** Decide who may handle a new request.
 * @param {string} kind - Request kind
 * @param {string} text - Body
 * @param {string} [title] - Subject
 * @returns {'agent'|'human'} Queue
 */
export const initialWaitingOn = (kind, text, title) => {
  const subject = withoutEscapes(subjectOf(text, title));
  if (
    kind === 'approval' ||
    (protectedSubject.test(subject) &&
      (kind === 'question' || asks.test(subject))) ||
    (/\b(?:should I|should we|can we|may we)\b/i.test(subject) &&
      privilegedAction.test(subject)) ||
    (permission.test(subject) && !asksRegistryPolicy(subject))
  ) {
    return 'human';
  }
  return 'agent';
};
