import { MARKDOWN_LIMITS } from './limits.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TAGS = new Set(
  'svg g defs style title desc path circle ellipse rect line polyline polygon text tspan textPath marker clipPath mask symbol use pattern linearGradient radialGradient stop'.split(
    ' '
  )
);
const ATTR = new Set(
  'id class role aria-label aria-labelledby aria-describedby viewBox width height x y x1 y1 x2 y2 cx cy rx ry r d points transform fill stroke opacity fill-opacity stroke-opacity stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient text-anchor dominant-baseline alignment-baseline dy dx font-size font-weight font-style font-family letter-spacing display visibility clip-path mask offset stop-color stop-opacity gradientUnits gradientTransform patternUnits patternContentUnits preserveAspectRatio'.split(
    ' '
  )
);
const CSS = new Set(
  'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset opacity color background-color font-family font-weight font-size font-style text-anchor text-decoration dominant-baseline alignment-baseline letter-spacing paint-order shape-rendering marker-start marker-mid marker-end visibility display clip-path stop-color stop-opacity'.split(
    ' '
  )
);

/**
 * Keeps numeric values, colors and local SVG paint references.
 * @param {string} value - CSS property or SVG presentation attribute
 * @returns {boolean} Whether the value can be serialized
 */
const paint = value =>
  /^[\w\s.,#%()+/'"\u002d]*$/.test(value) &&
  !/\b(?:url|image|image-set|cross-fade|src)\s*\(/i.test(
    value.replaceAll(/url\(#[\w-]+\)/gi, '')
  );

/**
 * Rebuilds diagram styles with inert local presentation properties.
 * @param {CSSStyleDeclaration} style - Parsed declarations
 * @returns {string} Filtered declarations
 */
const declarations = style =>
  Array.from(style)
    .flatMap(name => {
      const value = style.getPropertyValue(name).trim();
      return CSS.has(name) && paint(value) ? [`${name}:${value}`] : [];
    })
    .join(';');

/**
 * Preserves ordinary SVG-only selectors and discards all at-rules.
 * @param {string} text - The generated CSS
 * @returns {string} Filtered rules
 */
const rules = text => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(text.replaceAll(/@import[^;]*;/giu, ''));
  return Array.from(sheet.cssRules)
    .flatMap(rule => {
      if (
        !(rule instanceof CSSStyleRule) ||
        !/^[\w\s.#:>+~,*()[\]="'-]+$/.test(rule.selectorText)
      ) {
        return [];
      }
      const safe = declarations(rule.style);
      return safe ? [`${rule.selectorText}{${safe}}`] : [];
    })
    .join('\n');
};

/**
 * Copies only SVG-namespace drawing elements and explicitly allowed attributes.
 * @param {Element} input - An inert XML element
 * @param {XMLDocument} output - Fresh output document
 * @returns {Element | null} An inert drawing element
 */
const copyElement = (input, output) => {
  if (input.namespaceURI !== SVG_NS || !TAGS.has(input.localName)) {
    return null;
  }
  const element = output.createElementNS(SVG_NS, input.localName);
  for (const attr of input.attributes) {
    if (attr.localName === 'href' && /^#[\w.-]+$/.test(attr.value)) {
      element.setAttribute('href', attr.value);
    } else if (ATTR.has(attr.name) && paint(attr.value)) {
      element.setAttribute(attr.name, attr.value);
    }
  }
  const style = /** @type {SVGElement} */ (input).style;
  const filtered = style && declarations(style);
  if (filtered) {
    element.setAttribute('style', filtered);
  }
  return element;
};

/**
 * Copies a safe child and returns the element to visit when it has descendants.
 * @param {Node} child - A child of the source element
 * @param {Element} parent - Its parent in the inert document
 * @param {XMLDocument} output - Output document
 * @returns {[Element, Element] | undefined} Pair to visit next
 */
const copyChild = (child, parent, output) => {
  if (child.nodeType === Node.TEXT_NODE) {
    parent.append(child.textContent ?? '');
    return undefined;
  }
  if (!(child instanceof Element)) {
    return undefined;
  }
  const element = copyElement(child, output);
  if (!element) {
    return undefined;
  }
  parent.append(element);
  return [child, element];
};

/**
 * Walks the inert SVG tree iteratively to keep stack use bounded.
 * @param {Element} input - Input SVG root
 * @param {Element} root - Output SVG root
 * @param {XMLDocument} output - Output document
 */
const copyChildren = (input, root, output) => {
  const stack = [[input, root]];
  while (stack.length) {
    const [from, to] = /** @type {[Element, Element]} */ (stack.pop());
    if (from.localName === 'style') {
      to.textContent = rules(from.textContent ?? '');
      continue;
    }
    for (const child of from.childNodes) {
      const pair = copyChild(child, to, output);
      if (pair) {
        stack.push(pair);
      }
    }
  }
};

/**
 * Rebuilds a diagram without active elements, external dependencies or DTDs.
 * An iterative walk also bounds stack usage for large syntax trees.
 * @param {string} svg - Mermaid's SVG output
 * @returns {{svg: string, width: number, height: number, title: string, description: string}} The drawable result
 */
export const diagramImage = svg => {
  if (
    svg.length > MARKDOWN_LIMITS.diagramSvgChars ||
    /<!\s*(?:DOCTYPE|ENTITY)/i.test(svg)
  ) {
    throw new Error('Diagram output exceeds the rendering limit.');
  }
  const input = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const output = document.implementation.createDocument(SVG_NS, 'svg');
  const root = copyElement(input.documentElement, output);
  if (!root || root.localName !== 'svg') {
    throw new Error('Mermaid did not return a valid SVG.');
  }
  output.replaceChild(root, output.documentElement);
  copyChildren(input.documentElement, root, output);
  const [, , width, height] = (root.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[ ,]+/)
    .map(Number);
  const size = [width, height].map(value =>
    value && Number.isFinite(value)
      ? Math.min(4096, Math.max(1, Math.ceil(value)))
      : 240
  );
  root.setAttribute('width', String(size[0]));
  root.setAttribute('height', String(size[1]));
  return {
    svg: new XMLSerializer().serializeToString(root),
    width: size[0] ?? 240,
    height: size[1] ?? 240,
    title:
      root.querySelector('title')?.textContent?.trim() || 'Mermaid diagram',
    description: root.querySelector('desc')?.textContent?.trim() || '',
  };
};
