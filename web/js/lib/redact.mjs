/**
 * Consumes an OSC string once, even if it contains more introducers.
 * @param {string} value - Provider text
 * @param {number} start - First payload character
 * @returns {number} Last consumed index
 */
const skipOsc = (value, start) => {
  for (let i = start; i < value.length; i++) {
    const char = value[i];
    if (char === '\n') {
      return i - 1;
    }
    if (char === '\x07' || char === '\x9c') {
      return i;
    }
    if (char === '\x1b' && value[i + 1] === '\\') {
      return i + 1;
    }
  }
  return value.length - 1;
};

/**
 * @param {string} value - Provider text
 * @param {number} start - First parameter character
 * @returns {number} Last consumed CSI index
 */
const skipCsi = (value, start) => {
  let i = start;
  while (value[i] >= ' ' && value[i] <= '?') {
    i++;
  }
  return value[i] >= '@' && value[i] <= '~' ? i : i - 1;
};

/**
 * Keep source offsets for every surviving UTF-16 unit. Never discard the
 * prefix of a line at CR, since it can contain the opening quote.
 * @param {string} value - Provider text
 * @returns {{text: string, offsets?: Uint32Array}} Printable view
 */
const printableText = value => {
  // oxlint-disable-next-line no-control-regex
  if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(value)) {
    return { text: value };
  }
  const offsets = new Uint32Array(value.length);
  let text = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    const escape = char === '\x1b' ? value[i + 1] : '';
    if (char === '\x9d' || escape === ']') {
      i = skipOsc(value, i + (escape ? 2 : 1));
    } else if (char === '\x9b' || escape === '[') {
      i = skipCsi(value, i + (escape ? 2 : 1));
    } else if (
      char === '\n' ||
      char === '\t' ||
      (char === '\r' && value[i + 1] !== '\n') ||
      /^[\x20-\x7e\xa0-\uffff]$/u.test(char)
    ) {
      offsets[text.length] = i;
      text += char;
    }
  }
  return { text, offsets };
};

const MASK = 1;
const REMOVE = 2;
const USERINFO = 3;

/**
 * @param {string} text - Unmodified input view
 * @param {number} start - Value offset
 * @param {number} covered - End of the preceding mask
 * @param {boolean} pane - Match shell assignments across rows
 * @returns {number} End of the assignment to mask
 */
const assignmentEnd = (text, start, covered, pane) => {
  // Nested unquoted keys share a suffix. Visit and mark it only once.
  let end = Math.max(covered, valueEnd(text, start));
  if (pane && start >= covered) {
    end = Math.max(end, shellWord(text, start).end);
  }
  while (end < text.length && !/\s/u.test(text[end])) {
    end++;
  }
  return end;
};

/** @param {string} text - Unmodified input view
 * @param {Uint8Array} spans - Per-character union
 */
const urls = (text, spans) => {
  // Consume failed scheme candidates too, avoiding repeated suffix scans.
  const scheme = /\b[a-z][a-z0-9+.-]*(:\/\/)?/gi;
  for (const match of text.matchAll(scheme)) {
    if (!match[1]) {
      continue;
    }
    const start = match.index + match[0].length;
    let at = start;
    for (let i = start; i < text.length && !/[\s/?#]/u.test(text[i]); i++) {
      if (text[i] === '@') {
        at = i + 1;
      }
    }
    // The old rule also recognized a first @ after an unescaped ? or #
    // in a password. Keep that coverage even for malformed authorities.
    if (at === start) {
      for (let i = start; i < text.length && !/[\s/]/u.test(text[i]); i++) {
        if (text[i] === '@') {
          at = i + 1;
          break;
        }
      }
    }
    spans.fill(USERINFO, start, at);
  }
  const body = /\b[a-z][a-z0-9+.-]*(?::\/\/[^\s?#]*([?#]\S*)?)?/gi;
  for (const match of text.matchAll(body)) {
    if (match[1]) {
      const end = match.index + match[0].length;
      spans.fill(REMOVE, end - match[1].length, end);
    }
  }
};

const sensitive =
  /token|secret|password|passwd|credential|(?:api|private|master)[-_]?key|(?:^|[-_])key(?:$|[-_])/i;
const credentialHeader =
  /^(?:(?:proxy-)?authorization|cookie|x-api-key|private-token)$/i;

/**
 * @param {string} quote - Current shell quote
 * @param {string} next - Character after a backslash
 * @returns {boolean} Whether the backslash escapes the next character
 */
const shellEscape = (quote, next) =>
  quote !== "'" && (!quote || /["`$\\\n]/u.test(next));

/**
 * Decode the name through the first colon and track the source range of
 * the value across adjacent quoted and escaped segments.
 * @param {string} text - Unmodified input view
 * @param {number} offset - Start of word
 * @returns {{name: string, start: number, closing: number, end: number}} Word offsets
 */
const shellWord = (text, offset) => {
  let i = offset;
  const boundary = /[ \t\n|&;()<>]/u;
  let name = '';
  let quote = '';
  let start = 0;
  let closing = -1;
  while (i < text.length && (quote || !boundary.test(text[i]))) {
    let char = text[i++];
    if (char === quote) {
      quote = '';
      if (closing === 0) {
        closing = i - 1;
      }
      continue;
    }
    if (!quote && /["']/u.test(char)) {
      quote = char;
      continue;
    }
    if (char === '\\' && i < text.length && shellEscape(quote, text[i])) {
      char = text[i++];
      if (char === '\n') {
        continue;
      }
    }
    if (!start) {
      if (char === ':') {
        start = i;
        closing = quote ? 0 : -1;
      } else {
        name += char;
      }
    }
  }
  return { name, start, closing, end: i };
};

/**
 * @param {string} text - Unmodified input view
 * @param {Uint8Array} spans - Per-character union
 */
const shellHeaders = (text, spans) => {
  for (let i = 0; i < text.length; i++) {
    const { name, closing, end, start: value } = shellWord(text, i);
    let start = value;
    i = end;
    if (
      start &&
      credentialHeader.test(name.replace(/^(?:-H|--header=?)/u, ''))
    ) {
      while (start < end && /[ \t]/u.test(text[start])) {
        start++;
      }
      // Preserve a closing quote around the header or just its name and colon.
      if (closing === start) {
        start++;
      }
      spans.fill(MASK, start, closing === end - 1 ? closing : end);
    }
  }
};

const cookiePair = /[ \t]+[^\s;=]+=[^\s]*/y;
const option =
  /--(?:password|passwd|token|secret|api-key|apikey|auth|bearer|authorization|cookie|key)\b(?:[ \t]*=[ \t]*|\s+)/gi;

/**
 * @param {string} text - Printable command
 * @param {Uint8Array} spans - Per-character union
 */
const shellOptions = (text, spans) => {
  let covered = 0;
  for (const match of text.matchAll(option)) {
    const start = match.index + match[0].length;
    if (start >= covered) {
      covered = shellWord(text, start).end;
      spans.fill(MASK, start, covered);
    }
  }
};

const schemeValue =
  /(?:bearer|basic|token|digest|negotiate|ntlm|oauth2?|apikey|aws4-hmac-sha256)[ \t]+[^\s&;,]+/iy;

/** @param {string} text - Source
 * @param {number} start - Value offset
 * @returns {number} End of quoted value or scheme credential
 */
const valueEnd = (text, start) => {
  let end = start;
  const quote = text[end];
  if (quote === '"' || quote === "'") {
    end++;
    while (end < text.length && text[end] !== '\n') {
      const char = text[end++];
      if (char === quote) {
        break;
      }
      if (char === '\\' && end < text.length && text[end] !== '\n') {
        end++;
      }
    }
  } else {
    schemeValue.lastIndex = start;
    if (schemeValue.test(text)) {
      end = schemeValue.lastIndex;
    }
  }
  return end;
};

/**
 * A shell quote around the entire header can enclose several cookie pairs.
 * @param {string} text - Command text
 * @param {number} opening - Offset before the header name
 * @param {number} start - Value offset
 * @param {Record<string, number>} ends - End of the last string for each quote
 * @returns {number} End of the value, or zero for a separately quoted key or value
 */
const quotedHeaderEnd = (text, opening, start, ends) => {
  const quote = text[opening];
  if (quote !== '"' && quote !== "'") {
    return 0;
  }
  // The same quote inside the last string is escaped, and a string read from
  // there ends at the same place. Scan each string only once.
  if (opening >= ends[quote] - 1) {
    ends[quote] = valueEnd(text, opening);
  }
  const end = ends[quote];
  if (end <= start) {
    return 0;
  }
  return text[end - 1] === quote ? end - 1 : end;
};

/**
 * @param {string} key - Assignment name
 * @param {string} separator - Assignment delimiter
 * @returns {boolean} Whether the name is sensitive, including the legacy key substring rule
 */
const sensitiveAssignment = (key, separator) =>
  sensitive.test(key) || (separator === '=' && /key/i.test(key));

/** @param {string} text - Unmodified input view
 * @param {Uint8Array} spans - Per-character union
 * @param {Uint8Array} removed - URL delimiters
 * @param {boolean} pane - Match shell assignments across rows
 */
const assignments = (text, spans, removed, pane) => {
  const keys = /\b([\w-]+)(?:["']?[ \t]*([=:])[ \t]*)?/g;
  let covered = 0;
  // Kept apart from covered, which would extend the assignments inside a
  // quoted header past its closing quote.
  let quotedCovered = 0;
  let cookieEnd = 0;
  const quoteEnds = { '"': 0, "'": 0 };
  for (const match of text.matchAll(keys)) {
    const [, key, separator] = match;
    const header = separator === ':' && credentialHeader.test(key);
    if (!separator || (!header && !sensitiveAssignment(key, separator))) {
      continue;
    }
    const start = match.index + match[0].length;
    // Assignments inside userinfo end at its delimiter. Never eat the host.
    if (removed[start] === USERINFO) {
      continue;
    }
    const quoted =
      header && quotedHeaderEnd(text, match.index - 1, start, quoteEnds);
    if (quoted) {
      spans.fill(MASK, Math.max(start, quotedCovered), quoted);
      quotedCovered = Math.max(quotedCovered, quoted);
      continue;
    }
    let end = assignmentEnd(text, start, covered, pane);
    // No pair follows where the last cookie header already ended.
    if (header && /^cookie$/i.test(key) && end > cookieEnd) {
      cookiePair.lastIndex = end;
      while (text[end - 1] === ';' && cookiePair.test(text)) {
        end = cookiePair.lastIndex;
      }
      cookieEnd = end;
    }
    spans.fill(MASK, Math.max(start, covered), end);
    covered = end;
  }
};

const known =
  /\b(?:(?:vsp_[a-z]+_[a-z0-9]+_|hf_|gloas-|gh[pousr]_|github_pat_|glpat-|glptt-)[\w-]+|(?:sk|pplx)-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+)/g;
const jwt = /\beyJ[\w-]+(\.[\w-]+\.[\w-]+)?/g;
const credentials = [
  /\/bot(\d+:[\w-]+)/g,
  /\b(?:bearer|basic)\s+([\w.~+/=-]+)/gi,
  /\btoken\s+((?=[\w.~+/=-]*\d)[\w.~+/=-]{8,})/gi,
  /\bauthorization:[ \t]*(?:token|digest|negotiate|ntlm|oauth2?|apikey)\s+([^\s;,]+)/gi,
];

/**
 * Each rule sees the same text. A dense span union avoids sorting matches.
 * @param {string} text - Input view
 * @param {boolean} pane - Match shell assignments across rows
 * @returns {Uint8Array} Rendering action at each offset
 */
const collect = (text, pane) => {
  const spans = new Uint8Array(text.length);
  const removed = new Uint8Array(text.length);
  urls(text, removed);
  shellHeaders(text, spans);
  shellOptions(text, spans);
  assignments(text, spans, removed, pane);
  for (const match of text.matchAll(known)) {
    spans.fill(MASK, match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(jwt)) {
    if (match[1]) {
      spans.fill(MASK, match.index, match.index + match[0].length);
    }
  }
  for (const rule of credentials) {
    // A matched credential may itself introduce the next credential.
    const scanner = new RegExp(rule);
    let match;
    while ((match = scanner.exec(text))) {
      scanner.lastIndex = match.index + 1;
      const end = match.index + match[0].length;
      spans.fill(MASK, end - match[1].length, end);
    }
  }
  for (let i = 0; i < text.length; i++) {
    if (removed[i]) {
      spans[i] = REMOVE;
    }
  }
  return spans;
};

/**
 * Detect a continued header before assignment masking hides its scheme. Match
 * backwards from the end, since a forward search reads the rest of a word
 * again for every header name in it. Rule out other lines first, since a last
 * word of millions of characters can overflow the stack of that match.
 * @param {string} line - Raw provider line
 * @returns {boolean} Whether the credential can follow on the next line
 */
export const awaitsCredential = line => {
  const { text } = printableText(line);
  return (
    /(?:bearer|basic)\s*$|authorization[ \t]*:/iu.test(text) &&
    /$(?<=\b(?:bearer|basic|authorization[ \t]*:[ \t]*\S+)\s*)/iu.test(text)
  );
};

/**
 * Union the original and terminal-cleaned matches before emitting any text.
 * @param {unknown} value - Provider or log text
 * @param {{pane?: boolean}} [options] - Scan terminal rows together
 * @returns {string} Redacted text
 */
export const redactText = (value, { pane = false } = {}) => {
  if (typeof value !== 'string') {
    return '';
  }
  const { text, offsets } = printableText(value);
  const spans = collect(text, pane);
  const raw = offsets && collect(value, pane);
  let result = '';
  let masked = false;
  let line = '';
  for (let i = 0; i < text.length; i++) {
    const action = spans[i] || (raw && offsets && raw[offsets[i]]);
    if (action === REMOVE) {
      continue;
    }
    if (action === MASK && text[i] !== '\n') {
      if (!masked) {
        line += '[redacted]';
      }
      masked = true;
    } else {
      masked = false;
      if (text[i] === '\r') {
        line = '';
      } else {
        line += text[i];
        if (text[i] === '\n') {
          result += line;
          line = '';
        }
      }
    }
  }
  return result + line;
};
