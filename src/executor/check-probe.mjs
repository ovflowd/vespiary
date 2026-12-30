import { hash } from 'node:crypto';

/** @typedef {{file:string,line:number,place:string,from:string,to:string,source:string}} Probe */

/** Each keeps the module loading: a file that no longer parses fails in every
 * test that loads it, and says nothing about the rule. */
const SWAPS = new Map([
  ['===', '!=='],
  ['!==', '==='],
  ['&&', '||'],
  ['||', '&&'],
  ['<', '<='],
  ['<=', '<'],
  ['>', '>='],
  ['>=', '>'],
  ['+ 1', '- 1'],
  ['- 1', '+ 1'],
  ['true', 'false'],
  ['false', 'true'],
]);
/** @param {string} from - Text before
 * @param {string} to - Text after
 * @returns {boolean} Whether a probe makes this change */
export const isSwap = (from, to) => SWAPS.get(from) === to;

const OPERATORS =
  /(?<= )(?:[!=]==|&&|\|\||[<>]=?|[+-] 1\b)(?=[ ;,)\]\n])|(?<![\w$.'-])(?:true|false)(?![\w$'-]|\s*:)/g;

/** Comments, strings, templates and regular expressions. */
const QUOTED =
  /\/\*[^]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[^])*`|(?<=[(=,:[!&|?{};\n]\s*|return )\/(?![*/])(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/g;

/** Tests fail by themselves when changed, whatever the rule selects. */
const TEST = /(?:^|\/)__tests__\/|\.(?:test|spec|stories)\.[cm]?js$/;

/** @param {string} file - Repository path
 * @returns {boolean} Whether a probe can change what the file does */
export const canProbe = file => /\.[cm]?js$/.test(file) && !TEST.test(file);

/** Order by a digest, so that nobody chooses and a repeat takes the same.
 * @template T
 * @param {T[]} list - Choices
 * @param {string} seed - Rule digest and commit
 * @param {(item:T)=>string} key - Identity of a choice
 * @returns {T[]} The list in a fixed order nobody can steer */
const shuffled = (list, seed, key) =>
  list
    .map(item => ({ item, rank: hash('sha256', `${seed}\0${key(item)}`) }))
    .toSorted((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ item }) => item);

/** The files a probe can change the behaviour of. A kind without any cannot
 * be probed.
 * @param {string[]} files - Files of the kind
 * @param {string} seed - Rule digest and commit
 * @returns {string[]} In the order to try them */
export const probeFiles = (files, seed) =>
  shuffled(files.filter(canProbe), seed, file => file);

/** Name a line by its text and its number among equal lines, which holds when
 * others are inserted above it.
 * @param {string[]} lines - The whole file
 * @returns {string[]} A name for each */
function placesOf(lines) {
  /** @type {Map<string,number>} */
  const seen = new Map();
  return lines.map(line => {
    const text = line.trim();
    const number = (seen.get(text) ?? 0) + 1;
    seen.set(text, number);
    return `${hash('sha256', text).slice(0, 16)}.${number}`;
  });
}

/** Changes of one file's behaviour, in the order to try them. The caller checks
 * that the result still parses, as text alone cannot tell.
 * @param {string} file - Repository path
 * @param {string} source - Its text
 * @param {string} seed - Rule digest and commit
 * @returns {Probe[]} None when nothing in it can be changed safely */
export function probesOf(file, source, seed) {
  const code = source.replaceAll(QUOTED, text =>
    text.replaceAll(/[^\n]/g, ' ')
  );
  const places = placesOf(source.split('\n'));
  const found = [...code.matchAll(OPERATORS)].map(({ 0: from, index }) => {
    const to = SWAPS.get(from) ?? from;
    const line = code.slice(0, index).split('\n').length;
    return {
      file,
      line,
      place: places[line - 1],
      from,
      to,
      source: source.slice(0, index) + to + source.slice(index + from.length),
      index,
    };
  });
  return shuffled(found, `${seed}\0${file}`, ({ index }) => `${index}`).map(
    ({ index: _index, ...probe }) => probe
  );
}
