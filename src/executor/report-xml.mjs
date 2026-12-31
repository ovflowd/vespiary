// The part of XML that test reporters write. Anything else, such as a document
// type, a second root or a cut-off end, is an error.

const NAME = String.raw`[A-Za-z_][\w.:-]*`;
const ATTRIBUTE = String.raw`${NAME}\s*=\s*(?:"[^"<]*"|'[^'<]*')`;
const TOKEN = new RegExp(
  [
    String.raw`<!--([\s\S]*?)-->`,
    String.raw`<!\[CDATA\[([\s\S]*?)\]\]>`,
    String.raw`</(${NAME})\s*>`,
    String.raw`<(${NAME})((?:\s+${ATTRIBUTE})*)\s*(/?)>`,
    String.raw`([^<]+)`,
  ].join('|'),
  'gy'
);
const ATTRIBUTES = new RegExp(
  String.raw`(${NAME})\s*=\s*(?:"([^"]*)"|'([^']*)')`,
  'g'
);
const ENTITIES = new Map(
  Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })
);

/** @param {unknown} condition - What a document has to hold */
function assertXml(condition) {
  if (!condition) {
    throw new Error('Unsupported XML');
  }
}

/** @param {string} text - Text or attribute value
 * @returns {string} With its references resolved */
const decode = text =>
  text.replaceAll(
    /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([\da-fA-F]{1,6}));|&/g,
    (_, name, decimal, hex) => {
      assertXml(name || decimal || hex);
      return (
        ENTITIES.get(name) ??
        String.fromCodePoint(Number.parseInt(decimal ?? hex, decimal ? 10 : 16))
      );
    }
  );

/** @param {string} source - Attributes of one tag
 * @returns {Record<string,string>} Their values */
function attributesOf(source) {
  const entries = Array.from(
    source.matchAll(ATTRIBUTES),
    ([, name, double, single]) => [name, decode(double ?? single)]
  );
  assertXml(new Set(entries.map(([name]) => name)).size === entries.length);
  return Object.fromEntries(entries);
}

/** @param {string} xml - Whole document
 * @param {{open:(name:string,attributes:Record<string,string>)=>void,close:()=>void,text:(text:string)=>void,comment:(text:string)=>void}} on - Events in document order */
export function scanXml(xml, on) {
  const body = xml.replace(/^\uFEFF?(?:<\?xml\s[^<>]*\?>)?/, '');
  /** @type {string[]} */
  const open = [];
  let rooted = false;
  let read = 0;
  for (const match of body.matchAll(TOKEN)) {
    const [token, comment, cdata, end, tag, attributes, empty, text] = match;
    read += token.length;
    if (comment !== undefined) {
      on.comment(comment);
    } else if (end) {
      assertXml(open.pop() === end);
      on.close();
    } else if (tag) {
      assertXml(open.length || !rooted);
      rooted = true;
      on.open(tag, attributesOf(attributes));
      if (empty) {
        on.close();
      } else {
        open.push(tag);
      }
    } else {
      assertXml(open.length || (cdata === undefined && !text.trim()));
      on.text(cdata ?? decode(text));
    }
  }
  assertXml(rooted && !open.length && read === body.length);
}
