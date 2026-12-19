import { redactUserinfo } from './url.mjs';

/**
 * Shared scrubber API. Pass known credentials as trailing arguments.
 * scrubText(text, max = 300, ...secrets) masks before clipping.
 * scrubError(error, max, ...secrets) keeps only the clean message.
 * scrubRecord(value, ...secrets) copies JSON and masks string values without clipping.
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
const HEADER =
  /\b((?:(?:x-|anthropic-|openai-|x-goog-)?api-key|(?:proxy-)?authorization|cookie|(?:[\w-]+-)?(?:token|api-key|auth-key))["']?[ \t]*:|(?:bearer|basic)(?=\s))\s*[\s\S]*/i;

/** `token <value>`, as GitHub's authorization header has it. */
const TOKEN_HEADER = /\b(token)\s+([\w.~+/=-]{8,})/gi;

/** `NAME=value` where the name looks like a credential's. */
const SECRET_ASSIGNMENT =
  /\b([\w-]{0,80}(?:token|secret|key|password|passwd|credential)[\w-]{0,80})["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&;,]+)/gi;

/** A Telegram bot token in a URL path. */
const TELEGRAM_BOT = /\/bot\d+:[\w-]+/g;

/** Token formats known by their prefix: GitHub, Anthropic, OpenAI, Slack, JWTs. */
const KNOWN_TOKENS =
  /\b(?:(?:vsp_[a-z]+_[a-z0-9]+_|hf_|gloas-|gh[pousr]_|github_pat_|glpat-|glptt-)[\w-]+|sk-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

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

/** @type {ReadonlyMap<string,string>} */
const entities = new Map(
  Object.entries({
    plus: '+',
    sol: '/',
    equals: '=',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    colon: ':',
    percnt: '%',
    num: '#',
    bsol: '\\',
    lowbar: '_',
    period: '.',
    commat: '@',
    dollar: '$',
    excl: '!',
    ast: '*',
    lpar: '(',
    rpar: ')',
    comma: ',',
    semi: ';',
    quest: '?',
    Tab: '\t',
    NewLine: '\n',
  })
);
const ESCAPE =
  /%[\da-f]{2}|\\(?:u[d][89ab][\da-f]{2}\\u[d][c-f][\da-f]{2}|u[\da-f]{4}|["\\/bfnrt])|&(?:#(?:x[\da-f]+|\d+)|[a-z]+);/gi;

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
  if (!token.startsWith('&#')) {
    return entities.get(token.slice(1, -1)) ?? token;
  }
  const hex = token[2].toLowerCase() === 'x';
  const code = Number.parseInt(token.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
  return code <= 0x10ffff
    ? Buffer.from(String.fromCodePoint(code)).toString('latin1')
    : token;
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
 * Fold lines before interpreting escapes so even an escape may wrap.
 * Store both boundaries of each byte. At a removed line break, the
 * previous byte ends before the gap and the next starts after it.
 * @param {View} view - Current byte stream
 * @param {boolean} fold - Join continued lines
 * @returns {View} Same object when stable
 */
const decodeLayer = (view, fold) => {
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
  const pattern = fold ? /\r\n?[\t ]*|\n[\t ]*/g : ESCAPE;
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
 * @param {string} text - Original diagnostic
 * @param {Forms} forms - Credential spellings
 * @returns {string | null} Masked text or null when nothing matched
 */
const maskSecrets = (text, forms) => {
  if (!forms.literal.size && !forms.short.size) {
    return null;
  }
  const bytes = Buffer.from(text);
  /** @type {View} */
  let view = { stream: bytes.toString('latin1') };
  /** @type {[number,number][]} */
  const spans = [];
  // Search intermediate layers too. A literal credential can itself
  // contain escapes or newlines.
  for (let layer = 0; ; layer++) {
    const { stream, offsets } = view;
    /** @param {number} start - First byte
     * @param {number} end - Exclusive end */
    const add = (start, end) => {
      spans.push([
        offsets?.[start * 2] ?? start,
        offsets?.[end * 2 - 1] ?? end,
      ]);
    };
    findTerms(stream, forms.literal, 0, add);
    if (forms.hex.size) {
      for (const run of stream.matchAll(/[a-f\d]{16,}/gi)) {
        findTerms(run[0].toLowerCase(), forms.hex, run.index, add);
      }
    }
    if (forms.short.size) {
      for (const match of stream.matchAll(
        /\b[\w-]+[ \t]*[:=][ \t]*["']?([^\s"',;&]+)/g
      )) {
        if (forms.short.has(match[1])) {
          const end = match.index + match[0].length;
          add(end - match[1].length, end);
        }
      }
    }
    const folded = decodeLayer(view, true);
    const next = folded === view ? decodeLayer(view, false) : folded;
    if (next === view) {
      break;
    }
    // Bound adversarial nesting without exposing the undecoded tail.
    if (layer >= 32) {
      return '[redacted]';
    }
    view = next;
  }
  if (!spans.length) {
    return null;
  }
  let result = '';
  let cursor = 0;
  for (const [start, end] of spans.toSorted(([a], [b]) => a - b)) {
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
 * Mask whole blocks before terminal controls can erase their opening markers.
 * @param {string} text - Raw diagnostic
 * @returns {string} Diagnostic without private keys or header values
 */
export const maskDiagnosticBlocks = text =>
  text
    .replaceAll(
      /PuTTY-User-Key-File[\s\S]*?(?:Private-MAC:[^\r\n]*|$)/gi,
      '[redacted]'
    )
    .replaceAll(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)/g,
      '[redacted]'
    )
    .replace(HEADER, '$1 [redacted]');

/**
 * @param {string} text - Diagnostic
 * @param {number} max - Output limit
 * @param {Forms} forms - Known credential spellings
 * @returns {string} Clean diagnostic
 */
const cleanText = (text, max, forms) => {
  const clean = redactUserinfo(
    maskDiagnosticBlocks(maskSecrets(text, forms) ?? text)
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
    )
    .replaceAll(SECRET_ASSIGNMENT, '$1=[redacted]');

  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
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
