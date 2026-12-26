import { decodeHTML } from 'entities';

import { cutText } from './text.mjs';
import { redactUserinfo } from './url.mjs';

/**
 * Shared scrubber API. Pass known credentials as trailing arguments.
 * scrubText(text, max = 300, ...secrets) masks before clipping, and marks a cut as `cutText` does.
 * scrubError(error, max, ...secrets) keeps only the clean message.
 * scrubRecord(value, ...secrets) copies JSON and masks string values up to the diagnostic limit.
 * secretMatcher(secrets) builds a reusable predicate for listing fields.
 * containsSecret(value, secret) checks a single credential.
 */
/** The longest string a recorded entry keeps. */
export const MAX_LOG_TEXT = 300;

/** A URL's `user:password@`, and its query and fragment. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/]*@/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s?#]+)[?#]\S*/gi;
// Diagnostics may fold credentials across unindented lines. Once a header
// starts there is no reliable delimiter before the end of the diagnostic.
// A hyphen already creates a word boundary, so match only the suffix.
const MAX_DIAGNOSTIC = 256 * 1024;
const HEADER =
  /\b((?:(?:proxy-)?authorization|cookie|token|api-key|auth-key)["']?[ \t]*:|(?:bearer|basic)(?=\s))\s*[\s\S]*/i;

/** `token <value>`, as GitHub's authorization header has it. */
const TOKEN_HEADER = /\b(token)\s+([\w.~+/=-]{8,})/gi;

/** `NAME=` where the name looks like a credential's and a value follows, then
 * that value, in quotes or bare. */
const SECRET_NAME =
  /\b([\w-]{0,80}(?:token|secret|key|password|passwd|credential)[\w-]{0,80})["']?\s*[:=]\s*(?=[^\s&;,])/gi;
const QUOTED_VALUE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/y;
const BARE_VALUE = /[^\s&;,]+/y;

/** A Telegram bot token in a URL path. */
const TELEGRAM_BOT = /\/bot\d+:[\w-]+/g;

/**
 * Token formats known by their prefix: GitHub, Anthropic, OpenAI, Perplexity,
 * Slack, JWTs. A Telegram bot token has none: it is the bot's id and 35
 * characters.
 */
export const KNOWN_TOKENS =
  /(?:(?:vsp_[a-z]+_[a-z0-9]+_|hf_|gloas-|gh[pousr]_|github_pat_|glpat-|glptt-)[\w-]+|(?:sk|pplx)-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|\d{8,12}:[\w-]{35}(?![\w-]))/g;

/** @typedef {string | null | undefined} Credential */

/** @typedef {{literal:Set<string>, hex:Set<string>, short:Set<string>}} Forms */
/** @typedef {{stream:string, offsets?:Uint32Array}} View */

/** @type {{key:string, forms:Forms} | undefined} */
let cached;

/**
 * Cache just the latest credential set. All strings in the matcher use one
 * Latin-1 code unit per UTF-8 byte, including partially escaped UTF-8.
 * @param {Credential[]} secrets - Known credentials
 * @returns {Forms} Search terms
 */
const secretForms = secrets => {
  const key = JSON.stringify(secrets);
  if (cached?.key === key) {
    return cached.forms;
  }
  /** @type {Forms} */
  const forms = { literal: new Set(), hex: new Set(), short: new Set() };
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    const bytes = Buffer.from(secret);
    const raw = bytes.toString('latin1');
    if ([...secret].length < 8) {
      forms.short.add(raw);
      continue;
    }
    forms.literal.add(raw);
    forms.literal.add(raw.replaceAll(' ', '+'));
    forms.hex.add(bytes.toString('hex'));
    // Keep only sextets entirely inside the credential. The first and
    // last partial sextets can depend on arbitrary neighbouring bytes.
    for (let prefix = 0; prefix < 3; prefix++) {
      const blob = Buffer.concat([Buffer.alloc(prefix), bytes]);
      for (const alphabet of /** @type {const} */ (['base64', 'base64url'])) {
        const encoded = blob.toString(alphabet);
        forms.literal.add(
          encoded.slice(
            Math.ceil((prefix * 8) / 6),
            Math.floor((blob.length * 8) / 6)
          )
        );
        if (!prefix) {
          forms.literal.add(encoded);
          forms.literal.add(encoded.replace(/=+$/, ''));
        }
      }
    }
    forms.literal.add(
      bytes.toString('base64').replaceAll('+', '-').replaceAll('/', '_')
    );
  }
  cached = { key, forms };
  return forms;
};

const PERCENT = /%[\da-f]{2}/gi;
const JSON_ESCAPE =
  /\\(?:ud[89ab][\da-f]{2}\\ud[c-f][\da-f]{2}|u[\da-f]{4}|["\\/bfnrt])/gi;
const HTML = /&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]{0,31});?/gi;
const ESCAPES = [PERCENT, JSON_ESCAPE, HTML];
const FOLD = /\r\n?[\t ]*|\n[\t ]*/g;

/**
 * @param {string} token - An escape in the byte stream
 * @returns {string} Decoded bytes
 */
const decodeEscape = token => {
  if (token.startsWith('%')) {
    return String.fromCharCode(Number.parseInt(token.slice(1), 16));
  }
  if (token.startsWith('\\')) {
    try {
      return Buffer.from(JSON.parse(`"${token}"`)).toString('latin1');
    } catch {
      return token;
    }
  }
  return Buffer.from(decodeHTML(token)).toString('latin1');
};

/**
 * @param {string} stream - Current byte stream
 * @param {number} index - Line break
 * @param {number} read - First unconsumed byte
 * @returns {number} Beginning of optional indentation and continuation
 */
const continuationStart = (stream, index, read) => {
  let start = index;
  while (start > read && /[ \t]/.test(stream[start - 1])) {
    start--;
  }
  if (start > read && stream[start - 1] === '\\') {
    start--;
  }
  while (start > read && /[ \t]/.test(stream[start - 1])) {
    start--;
  }

  return start;
};

/**
 * Store both boundaries of each byte. At a removed line break, the
 * previous byte ends before the gap and the next starts after it.
 * @param {View} view - Current byte stream
 * @param {RegExp} pattern - Continuations or escapes to decode
 * @returns {View} Same object when stable
 */
const decodeLayer = (view, pattern) => {
  const { stream, offsets } = view;
  let read = 0;
  let write = 0;
  /** @type {Uint32Array | undefined} */
  let next;
  /**
   * @param {number} first - First byte consumed
   * @param {number} last - Last byte consumed
   */
  const mapByte = (first, last) => {
    next ??= new Uint32Array(stream.length * 2);
    next[write++] = offsets?.[first * 2] ?? first;
    next[write++] = offsets?.[last * 2 + 1] ?? last + 1;
  };
  let changed = false;
  let output = '';
  const fold = pattern === FOLD;
  for (const match of stream.matchAll(pattern)) {
    const token = match[0];
    const replacement = fold ? '' : decodeEscape(token);
    if (replacement === token) {
      continue;
    }
    changed = true;
    const start = fold
      ? continuationStart(stream, match.index, read)
      : match.index;
    output += stream.slice(read, start) + replacement;
    while (read < start) {
      mapByte(read, read);
      read++;
    }
    for (let i = 0; i < replacement.length; i++) {
      mapByte(start, match.index + token.length - 1);
    }
    read = match.index + token.length;
  }
  if (!changed) {
    return view;
  }
  output += stream.slice(read);
  while (read < stream.length) {
    mapByte(read, read);
    read++;
  }
  return { stream: output, offsets: next };
};

/**
 * @param {string} stream - Bytes to search
 * @param {Set<string>} terms - Literal needles
 * @param {number} base - Start of this run in the current view
 * @param {(start:number,end:number)=>void} add - Record a match
 */
const findTerms = (stream, terms, base, add) => {
  // On large diagnostics, skip a full scan for any needle containing
  // a byte pair that never occurs in the input.
  let pairs;
  if (stream.length >= 65536 && terms.size >= 32) {
    pairs = new Uint8Array(65536);
    for (let i = 1; i < stream.length; i++) {
      pairs[stream.charCodeAt(i - 1) * 256 + stream.charCodeAt(i)] = 1;
    }
  }
  for (const needle of terms) {
    if (pairs && !hasPairs(needle, pairs)) {
      continue;
    }
    let start = stream.indexOf(needle);
    while (start !== -1) {
      add(base + start, base + start + needle.length);
      start = stream.indexOf(needle, start + 1);
    }
  }
};

/**
 * @param {string} needle - Bytes to check
 * @param {Uint8Array} pairs - Adjacent bytes present in the input
 * @returns {boolean} Whether a match is possible
 */
const hasPairs = (needle, pairs) => {
  for (let i = 1; i < needle.length; i++) {
    if (!pairs[needle.charCodeAt(i - 1) * 256 + needle.charCodeAt(i)]) {
      return false;
    }
  }
  return true;
};

/**
 * @param {View} view - Decoded bytes and original boundaries
 * @param {Forms} forms - Credential spellings
 * @param {(start:number,end:number)=>void} record - Match in original bytes
 */
const searchView = (view, forms, record) => {
  const { stream, offsets } = view;
  /** @param {number} start - First byte
   * @param {number} end - Exclusive end */
  const add = (start, end) => {
    record(offsets?.[start * 2] ?? start, offsets?.[end * 2 - 1] ?? end);
  };
  findTerms(stream, forms.literal, 0, add);
  if (forms.hex.size) {
    for (const run of stream.matchAll(/[a-f\d]{16,}/gi)) {
      findTerms(run[0].toLowerCase(), forms.hex, run.index, add);
    }
  }
  // Decode just the adjacent UTF-8 code points, keeping byte offsets intact.
  if (!forms.short.size) {
    return;
  }
  const bytes = Buffer.from(stream, 'latin1');
  findTerms(stream, forms.short, 0, (start, end) => {
    if (
      !/[\p{L}\p{N}]$/u.test(
        bytes.toString('utf8', Math.max(0, start - 4), start)
      ) &&
      !/^[\p{L}\p{N}]/u.test(bytes.toString('utf8', end, end + 4))
    ) {
      add(start, end);
    }
  });
};

/**
 * @param {string} text - Original diagnostic
 * @param {Forms} forms - Credential spellings
 * @returns {string | null} Masked text or null when nothing matched
 */
const maskSecrets = (text, forms) => {
  if (!forms.literal.size && !forms.short.size) {
    return null;
  }
  if (Buffer.byteLength(text) > 1024 * 1024) {
    return '[redacted]';
  }
  const bytes = Buffer.from(text);
  // Multiple decoding orders can match the same bytes. Keep the furthest
  // end at each start so merging even dense overlaps takes one linear pass.
  /** @type {Uint32Array | undefined} */
  let ends;
  /** @param {number} start - Original byte offset
   * @param {number} end - Exclusive end */
  const record = (start, end) => {
    ends ??= new Uint32Array(bytes.length);
    ends[start] = Math.max(ends[start], end);
  };
  // Fail closed on excessive nesting or work.
  const seen = new Set();
  let budget = 8 * 1024 * 1024;
  /** @param {View} view - Current spelling
   * @param {number} depth - Escape layers decoded
   * @returns {boolean} Whether the search completed */
  const visit = (view, depth) => {
    if (seen.has(view.stream)) {
      return true;
    }
    budget -= view.stream.length;
    if (depth > 4 || budget < 0) {
      return false;
    }
    seen.add(view.stream);
    searchView(view, forms, record);
    // An escape can wrap across lines, but a decoded newline can also
    // belong to the credential. Explore both spellings at the same depth.
    const folded = decodeLayer(view, FOLD);
    if (folded !== view && !visit(folded, depth)) {
      return false;
    }
    return ESCAPES.every(rule => visit(decodeLayer(view, rule), depth + 1));
  };
  if (!visit({ stream: bytes.toString('latin1') }, 0)) {
    return '[redacted]';
  }
  if (!ends) {
    return null;
  }
  let result = '';
  let cursor = 0;
  for (let start = 0; start < ends.length; start++) {
    const end = ends[start];
    if (!end) {
      continue;
    }
    if (start >= cursor) {
      result += `${bytes.toString('utf8', cursor, start)}[redacted]`;
    }
    cursor = Math.max(cursor, end);
  }
  return result + bytes.toString('utf8', cursor);
};

/**
 * @param {string[]} secrets - Known credentials for one listing
 * @returns {(value: string) => boolean} Whether a field contains a credential
 */
export const secretMatcher = secrets => {
  const forms = secretForms(secrets);
  return value => maskSecrets(value, forms) !== null;
};

/**
 * @param {string} value - A field from an untrusted listing
 * @param {string} secret - A known credential
 * @returns {boolean} Whether a credential appears in the field
 */
export const containsSecret = (value, secret) => secretMatcher([secret])(value);

/**
 * Mask private keys. Only their first line tells what they are, so call this
 * before cutting off the start of a text.
 * @param {string} text - Raw diagnostic
 * @returns {string} Diagnostic without private keys
 */
export const maskPrivateKeys = text =>
  text
    .replaceAll(
      /PuTTY-User-Key-File[\s\S]*?(?:Private-MAC:[^\r\n]*|$)/gi,
      '[redacted]'
    )
    .replaceAll(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)/g,
      '[redacted]'
    );

/**
 * Mask whole blocks before terminal controls can erase their opening markers.
 * @param {string} text - Raw diagnostic
 * @param {number} [limit] - Maximum input length
 * @returns {string} Diagnostic without private keys or header values
 */
export const maskDiagnosticBlocks = (text, limit = MAX_DIAGNOSTIC) =>
  maskPrivateKeys(text.slice(0, limit)).replace(HEADER, '$1 [redacted]');

/**
 * Mask the value after each name of a credential, also after a name inside
 * another value: a quote that never closes takes the next one, and `secret:`
 * above `password:` takes that word for its value.
 * @param {string} text - Diagnostic
 * @returns {string} Masked text
 */
const maskAssignments = text => {
  let result = '';
  let cursor = 0;
  let bareEnd = 0;
  SECRET_NAME.lastIndex = 0;
  for (let match; (match = SECRET_NAME.exec(text));) {
    const [before, name] = match;
    const start = match.index + before.length;
    // The value can hold the next name.
    SECRET_NAME.lastIndex = match.index + name.length;
    QUOTED_VALUE.lastIndex = start;
    let end = QUOTED_VALUE.test(text) ? QUOTED_VALUE.lastIndex : 0;
    if (!end) {
      // Names inside one bare value share its end. Finding it anew for each
      // would take quadratic time.
      if (start >= bareEnd) {
        BARE_VALUE.lastIndex = start;
        BARE_VALUE.test(text);
        bareEnd = BARE_VALUE.lastIndex;
      }
      end = bareEnd;
    }
    if (/^token=(?:\.\.\.|…)(?:\)_?)?$/i.test(text.slice(match.index, end))) {
      continue;
    }
    if (match.index >= cursor) {
      result += `${text.slice(cursor, match.index)}${name}=[redacted]`;
    }
    cursor = Math.max(cursor, end);
  }
  return result + text.slice(cursor);
};

/**
 * @param {string} text - Diagnostic
 * @param {number} max - Output limit
 * @param {Forms} forms - Known credential spellings
 * @param {number} [limit] - Maximum input length
 * @returns {string} Clean diagnostic
 */
const cleanText = (text, max, forms, limit) => {
  const masked = redactUserinfo(
    maskDiagnosticBlocks(maskSecrets(text, forms) ?? text, limit)
  )
    .replaceAll(/\b((?:__Host-)?vsp_session)\s*=\s*[^;\s]+/gi, '$1=[redacted]')
    .replaceAll(URL_USERINFO, '$1')
    .replaceAll(URL_QUERY, '$1')
    .replaceAll(TELEGRAM_BOT, '/bot[redacted]')
    .replaceAll(
      /\b(authorization|x-access-token|private-token)["']?\s*[:=]\s*["']?((?:bearer|basic|token)\s+)?[^\s"',;]+/gi,
      '$1: $2[redacted]'
    )
    .replaceAll(KNOWN_TOKENS, '[redacted]')
    .replaceAll(TOKEN_HEADER, (match, label, value) =>
      /^[a-z]{8,15}$/.test(value) ? match : `${label} [redacted]`
    );

  return cutText(maskAssignments(masked), max);
};

/**
 * @param {string} text - Diagnostic
 * @param {number} [max] - Output limit
 * @param {...Credential} secrets - Known credentials
 * @returns {string} Clean diagnostic
 */
export const scrubText = (text, max = MAX_LOG_TEXT, ...secrets) =>
  cleanText(text, max, secretForms(secrets));

/**
 * @param {unknown} error - The caught failure
 * @param {number} [max] - Output limit
 * @param {...(string | null | undefined)} secrets - Known credentials
 * @returns {string} A safe message without the original stack or cause
 */
export const scrubError = (error, max, ...secrets) =>
  scrubText(
    error instanceof Error ? error.message : String(error),
    max,
    ...secrets
  );

/**
 * Scrubs string fields of JSON records, including nested arrays, without
 * mutating the record. Stop at excessive depth.
 *
 * @template T
 * @param {T} value - The stored or incoming record
 * @param {...(string | null | undefined)} secrets - Known credentials
 * @returns {T} Its clean copy
 */
export const scrubRecord = (value, ...secrets) => {
  const forms = secretForms(secrets);
  /**
   * @param {unknown} field - Current field
   * @param {number} depth - Nesting depth
   * @returns {unknown} Clean copy
   */
  const visit = (field, depth) => {
    if (depth >= 64) {
      return '[truncated]';
    }
    if (typeof field === 'string') {
      return cleanText(field, Infinity, forms);
    }
    if (Array.isArray(field)) {
      return field.map(item => visit(item, depth + 1));
    }
    if (field && typeof field === 'object') {
      return Object.fromEntries(
        Object.entries(field).map(([key, item]) => [
          key,
          visit(item, depth + 1),
        ])
      );
    }
    return field;
  };
  return /** @type {T} */ (visit(value, 0));
};

/** Decode one layer of diagnostic escapes for credential pattern checks.
 * @param {string} text - Untrusted input
 * @returns {string}
 * Decoded text for matching, with undecodable content retained.
 */
export const decodeDiagnostic = text => {
  let view = /** @type {View} */ ({
    stream: Buffer.from(text).toString('latin1'),
  });
  for (const pattern of [FOLD, ...ESCAPES]) {
    view = decodeLayer(view, pattern);
  }
  return Buffer.from(view.stream, 'latin1').toString();
};

/** Scan a size-bounded upload without applying the diagnostic truncation limit.
 * @param {string} text - Complete input
 * @returns {boolean} Whether a credential pattern would cause redaction.
 */
export const hasCredentialPattern = text =>
  cleanText(text, Infinity, secretForms([]), text.length) !== text;
