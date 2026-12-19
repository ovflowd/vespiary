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

/** Check both literal text and credentials split across tabs or carriage returns.
 * @param {string} text - One representation of the field
 */
const sensitive = text =>
  hasCredentialPattern(text) ||
  /-----BEGIN .*PRIVATE KEY-----/i.test(text) ||
  splitHeader.test(text) ||
  /\b(?:b\s*e\s*a\s*r\s*e\s*r|b\s*a\s*s\s*i\s*c)\s/i.test(text);

/** Inspect printable encodings without changing the saved spelling.
 * @param {string} value - Candidate field
 */
const encodedSecret = value => {
  for (const [run] of value.matchAll(/[A-Za-z0-9+/_-]{12,}={0,2}/g)) {
    for (const form of /** @type {const} */ (['base64', 'hex'])) {
      const decoded = Buffer.from(run, form).toString();
      if (!decoded.includes('\uFFFD') && sensitive(decoded)) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Reject credentials even when split by control characters.
 * @param {string} value - A field
 */
export const cleanBody = value => {
  const text = value.replaceAll(/[^\P{Cc}\t\n\r]|\p{Cf}/gu, '');
  let candidate = text;
  for (let depth = 0; depth <= 4; depth++) {
    if (
      !candidate.trim() ||
      sensitive(candidate) ||
      sensitive(candidate.replaceAll(/\s/g, '')) ||
      sensitive(candidate.replaceAll(/[\t\r\n]/g, '')) ||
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

/** Trim surrounding whitespace only for titles and tags.
 * @param {string} value - Metadata field
 */
const clean = value => cleanBody(value).trim();

/** Validate field boundaries as they appear in model input and Markdown.
 * @param {{title:string,body:string,tags?:string[]}} record - Reference note
 */
export const cleanRecord = record => {
  const title = clean(record.title);
  const body = cleanBody(record.body);
  const tags = (record.tags ?? []).map(clean);
  cleanBody([title, body, ...tags].join('\n'));
  return { title, body, tags };
};
