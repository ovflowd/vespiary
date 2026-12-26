import { invalid } from '#core/errors.mjs';

/** A single regular ustar member keeps signatures and embedded files together.
 * @param {string} index - Original UTF-8 index
 * @returns {string} Base64 tar holding only `index.json`. */
export function packIndex(index) {
  const data = Buffer.from(index);
  const tar = Buffer.alloc(1536 + Math.ceil(data.length / 512) * 512);
  tar.write('index.json');
  tar.write('0000644\x000000000\x000000000\x00', 100);
  tar.write(data.length.toString(8).padStart(11, '0'), 124);
  tar.write('00000000000', 136);
  tar.fill(32, 148, 156);
  tar.write('0', 156);
  tar.write('ustar\x0000', 257);
  const sum = tar.subarray(0, 512).reduce((a, b) => a + b, 0);
  tar.write(`${sum.toString(8).padStart(6, '0')}\x00 `, 148);
  data.copy(tar, 512);
  return tar.toString('base64');
}

/** Accept only the exported layout. Never extract archive paths.
 * @param {string} bundle - Bounded base64 tar
 * @returns {string} The verified index text. */
export function unpackIndex(bundle) {
  const tar = Buffer.from(bundle, 'base64');
  const length = Number.parseInt(tar.toString('ascii', 124, 135), 8);
  const index = tar.toString('utf8', 512, 512 + length);
  if (!length || length > 524288 || packIndex(index) !== bundle) {
    throw invalid('Invalid hub bundle');
  }
  return index;
}
