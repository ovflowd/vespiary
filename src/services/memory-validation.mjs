import { invalid } from '#core/errors.mjs';
import { hasCredentialPattern, decodeDiagnostic } from '#core/scrub.mjs';

const splitHeader = new RegExp(
  [
    'authorization',
    'cookie',
    'token',
    'api-key',
    'auth-key',
    'password',
    'secret',
    'credential',
  ]
    .map(name => name.split('').join(String.raw`\s*`) + String.raw`\s*[:=]`)
    .join('|'),
  'i'
);

const schemes = ['Basic', 'Bearer', 'Digest', 'Token', 'Negotiate', 'NTLM'];
const scheme = new RegExp(
  String.raw`\b(${schemes.map(name => name.split('').join(String.raw`\s*`)).join('|')})\s+(?=[\w.~+/=-])`,
  'i'
);

/**
 * Report only the scheme, even when the value spans multiple fields.
 * @param {string} text - One representation of the field
 * @param {string} field - Location in the note
 * @returns {boolean} Whether the text looks like a credential
 */
const sensitive = (text, field) => {
  const match = scheme.exec(text);
  if (match) {
    const word = match[1].replaceAll(/\s/g, '').toLowerCase();
    const name = schemes.find(item => item.toLowerCase() === word);
    const example = name === 'Basic' ? ", e.g. 'Visual Basic' → 'VB'" : '';
    throw invalid(
      `Possible credential in ${field} at character ${match.index + 1}: the text '${name} …' looks like a credential; rephrase it${example}.`
    );
  }
  return (
    hasCredentialPattern(text) ||
    /-----BEGIN .*PRIVATE KEY-----/i.test(text) ||
    splitHeader.test(text)
  );
};

/**
 * Inspect printable encodings without changing the saved spelling.
 * @param {string} value - Candidate field
 * @returns {boolean} Whether an encoded credential was found
 */
const encodedSecret = value => {
  for (const match of value.matchAll(/[A-Za-z0-9+/_-]{12,}={0,2}/g)) {
    const [run] = match;
    for (const form of /** @type {const} */ (['base64', 'hex'])) {
      const decoded = Buffer.from(run, form).toString();
      if (
        !decoded.includes('\uFFFD') &&
        sensitive(
          decoded,
          `decoded block starting at character ${match.index + 1}`
        )
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Reject credentials even when split by control characters.
 * @param {string} value - A field
 * @param {string} [field] - Location in the note
 * @returns {string} The text without control characters
 */
export const cleanBody = (value, field = 'text') => {
  const text = value.replaceAll(/[^\P{Cc}\t\n\r]|\p{Cf}/gu, '');
  let candidate = text;
  for (let depth = 0; depth <= 4; depth++) {
    if (
      !candidate.trim() ||
      sensitive(candidate, depth ? `decoded ${field}` : field) ||
      sensitive(candidate.replaceAll(/\s/g, ''), `normalized ${field}`) ||
      sensitive(candidate.replaceAll(/[\t\r\n]/g, ''), `normalized ${field}`) ||
      encodedSecret(candidate)
    ) {
      break;
    }
    const decoded = decodeDiagnostic(candidate);
    if (decoded === candidate) {
      return text;
    }
    candidate = decoded.replaceAll(/[^\P{Cc}\t\n\r]|\p{Cf}/gu, '');
  }
  throw invalid('Empty memory field or possible credential');
};

/**
 * Validate field boundaries as they appear in model input and Markdown.
 * @param {{title:string,body:string,tags?:string[]}} record - Reference note
 * @returns {{ title: string, body: string, tags: string[] }} The cleaned title,
 * body and tags
 */
export const cleanRecord = record => {
  const title = cleanBody(record.title, 'title').trim();
  const body = cleanBody(record.body, 'body');
  const tags = (record.tags ?? []).map((tag, index) =>
    cleanBody(tag, `tag ${index + 1}`).trim()
  );
  cleanBody([title, body, ...tags].join('\n'), 'combined memory');
  return { title, body, tags };
};
