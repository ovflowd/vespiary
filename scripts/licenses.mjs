import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  readdirSync,
  lstatSync,
  writeFileSync,
} from 'node:fs';

/** The grant that goes with a reviewed credit when a package ships none. */
const MIT_GRANT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * @param {string} path - Repository path
 * @returns {string} Trimmed UTF-8 file contents.
 */
const read = path => readFileSync(path, 'utf8').trim();
/**
 * Files consumed by the offline license inventory.
 * @template {string} Path
 * @typedef {Path extends 'scripts/licenses.json' ? {
 * licenses: string[],
 * assets: Record<string, {license: string, source: string}>,
 * mitCredits: Record<string, string>
 * } : Path extends 'package-lock.json' ? {packages: Record<string, {
 * license: string, version: string, dev?: boolean
 * }>} : Path extends `${string}/vendor.json` ? {
 * sha256: Record<string, string>, license: string, version: string, package: string,
 * icons?: Record<string, {title:string}>
 * } : {name?: string, version?: string, license?: string, licenseFile?: string}}
 * JsonFile
 */

/**
 * @template {string} Path
 * @param {Path} path - JSON file
 * @returns {JsonFile<Path>} The decoded JSON value.
 */
const json = path => JSON.parse(read(path));

/** Reject duplicate screenshot paths before using the decoded license records.
 * @param {string} manifest - Raw license manifest
 * @returns {JsonFile<'scripts/licenses.json'>} License policy
 */
export function readLicensePolicy(manifest) {
  const parsed = JSON.parse(manifest);
  const seen = new Set();
  // Match whole JSON strings so descriptions cannot be mistaken for keys.
  for (const [, key, colon] of manifest.matchAll(
    /("(?:[^"\\]|\\.)*")(?:\s*(:))?/g
  )) {
    if (!colon) {
      continue;
    }
    const path = JSON.parse(key);
    if (!path.startsWith('docs/assets/screenshots/')) {
      continue;
    }
    if (seen.has(path)) {
      throw new Error(`Duplicate screenshot asset: ${path}`);
    }
    seen.add(path);
  }
  return parsed;
}

const policy = readLicensePolicy(read('scripts/licenses.json'));

/** Reject unreviewed SPDX expressions.
 * @param {string} name - Component
 * @param {string} license - Declared license
 */
export const checkLicense = (name, license) => {
  if (!license) {
    throw new Error(`${name}: missing declared SPDX license`);
  }
  if (!policy.licenses.includes(license)) {
    throw new Error(`${name}: review license ${license}`);
  }
};

/**
 * @param {Buffer} bytes - Tracked file contents
 * @returns {boolean}
 * Whether the input contains invalid UTF-8 or non-text control characters.
 */
const isBinary = bytes =>
  !isUtf8(bytes) ||
  bytes.some(byte => byte < 32 && ![9, 10, 12, 13].includes(byte));

/** Verify every tracked asset and vendor path.
 * @param {string[]} files - Repository inventory
 */
export const checkFiles = files => {
  for (const file of files) {
    if (/(^|\/)(?:vendor(?:ed)?|third[_-]party)\//.test(file)) {
      const dir = file.slice(0, file.lastIndexOf('/'));
      if (
        !vendors.includes(dir) ||
        (!file.endsWith('/vendor.json') &&
          !Object.hasOwn(
            json(`${dir}/vendor.json`).sha256,
            file.slice(dir.length + 1)
          ))
      ) {
        throw new Error(`Unlisted vendor file: ${file}`);
      }
    }
    if (
      /\.(?:png|svgz?|jpe?g|gif|webp|avif|apng|jxl|hei[cf]|ico|icns|bmp|tiff?|woff2?|otf|tt[fc]|eot|mp3|ogg|wav|mp4|webm|pdf)$/i.test(
        file
      ) ||
      isBinary(readFileSync(file))
    ) {
      const asset = policy.assets[file];
      if (!asset?.source?.trim()) {
        throw new Error(`Missing asset source: ${file}`);
      }
      // Only the project's own work may carry the project's licence.
      const own =
        asset.license === 'BUSL-1.1' && asset.source.startsWith('Vespiary');
      if (!own) {
        checkLicense(file, asset.license);
      }
    }
  }
};
const vendors = [
  'web/vendor/redoc',
  'web/vendor/markdown-it',
  'web/vendor/markdown-it-footnote',
  'web/vendor/highlight',
  'web/vendor/mermaid',
  'web/js/vendor/simple-icons',
  'web/js/vendor/libphonenumber',
];

const supplemental =
  /^(?:notice|attribution|authors|patents|copyright|third_party_licenses|third_party_notices)(?:[.-]|$)/i;
const standard =
  /^(?:licen[cs]e|copying|unlicense)(?:-[\w.-]+|\.(?:md|txt|apache))?$/i;

/** Only follow package-local files explicitly paired with a reviewed SPDX id.
 * @param {string} dir - Package directory
 * @param {any} manifest - Package metadata
 * @returns {string}
 * License text, or an empty string when the declaration cannot be followed.
 */
const declaredText = (dir, { licenseFile, license, name }) => {
  if (typeof licenseFile !== 'string' || !license) {
    return '';
  }
  const relative = licenseFile.replace(/^\.\//, '');
  const parts = relative.split('/');
  if (standard.test(relative) || supplemental.test(parts.at(-1) ?? '')) {
    return '';
  }
  checkLicense(name ?? dir, license);
  let path = dir;
  for (const part of parts) {
    if (['', '.', '..'].includes(part) || part.includes('\\')) {
      throw new Error(`Invalid license file for ${name ?? dir}`);
    }
    path += `/${part}`;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) {
      return '';
    }
  }
  return lstatSync(path).isFile() ? read(path) : '';
};

/** Collect distributed license files, including notices embedded in READMEs.
 * @param {string} dir - Package directory
 * @returns {string} Notice text with supplements after the packaged licenses.
 */
export const notices = dir => {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => file.name)
    .toSorted();
  /**
   * @param {RegExp} pattern - File names to collect
   * @returns {string[]} Nonempty contents of matching license files.
   */
  const collect = pattern =>
    files
      .filter(file => pattern.test(file))
      .map(file => read(`${dir}/${file}`))
      .filter(Boolean);
  const texts = collect(standard);
  const supplements = collect(supplemental);
  const manifest = files.includes('package.json')
    ? json(`${dir}/package.json`)
    : {};
  const { name, version, license } = manifest;
  const declared = declaredText(dir, manifest);
  if (declared) {
    texts.push(declared);
  }
  if (!texts.length) {
    const doc = files.find(file => /^readme\.md$/i.test(file));
    const embedded =
      doc &&
      read(`${dir}/${doc}`).match(
        /Copyright \(c\)[^]*Permission is hereby granted[^]*/i
      );
    const credit = policy.mitCredits[`${name}@${version}`];
    if (!embedded && (!credit || license !== 'MIT')) {
      throw new Error(
        `Missing license text for ${name ?? dir}${license ? '' : ' and no declared SPDX license'}`
      );
    }
    texts.unshift(embedded?.[0] ?? `${credit}\n${MIT_GRANT}`);
  }
  return [...texts, ...supplements].join('\n\n');
};

/**
 * Generate offline from a clean npm ci installation.
 *
 * @returns {string} Complete text of THIRD_PARTY_NOTICES.
 */
const generate = () => {
  const parts = [];
  for (const [dir, entry] of Object.entries(
    json('package-lock.json').packages
  )) {
    // The entry with no folder is Vespiary itself, not a dependency.
    if (dir) {
      checkLicense(dir, entry.license);
    }
    if (!dir || entry.dev) {
      continue;
    }
    parts.push(
      `${dir.split('node_modules/').pop()}@${entry.version} (${entry.license})\n${notices(dir)}`
    );
  }
  for (const dir of vendors) {
    const info = json(`${dir}/vendor.json`);
    for (const [file, digest] of Object.entries(info.sha256)) {
      if (hash('sha256', readFileSync(`${dir}/${file}`)) !== digest) {
        throw new Error(`Vendor file changed: ${dir}/${file}`);
      }
    }
    if (dir === 'web/vendor/redoc') {
      info.license = 'MIT';
      const comments =
        read(`${dir}/redoc.standalone.js`).match(/\/\*[*!][\s\S]*?\*\//g) ?? [];
      const embedded = comments.filter(comment =>
        /licen[cs]e|copyright/i.test(comment)
      );
      parts.push(['Redoc embedded notices', ...new Set(embedded)].join('\n'));
    }
    checkLicense(dir, info.license);
    const marks = info.icons
      ? `\nMarks: ${Object.values(info.icons)
          .map(icon => icon.title)
          .join(', ')}`
      : '';
    const checksums =
      dir.startsWith('web/vendor/') && dir !== 'web/vendor/redoc'
        ? `\n${Object.entries(info.sha256)
            .filter(([file]) => file.endsWith('.mjs'))
            .map(([file, digest]) => `  ${file} — SHA-256 ${digest}`)
            .join('\n')}`
        : '';
    parts.push(
      `${dir} — ${info.package}@${info.version} (${info.license})${marks}${checksums}\n${notices(dir)}`
    );
  }
  return formatNotices(parts);
};

/** @param {string[]} parts - Collected notices without the preamble
 * @returns {string}
 * Notice text with normalized line endings and a final newline.
 */
export const formatNotices = parts => {
  const header = [
    'Third-party notices for Vespiary',
    'Catalogue facts: https://ollama.com/library and https://huggingface.co/mlx-community. System fonts. Marketplace content comes from configured hubs.',
  ];
  if (!parts.some(part => part.trim())) {
    throw new Error('Empty third-party notice');
  }
  return `${[...header, ...parts]
    .join('\n\n--------------------\n\n')
    .replaceAll('\r\n', '\n')
    .replaceAll(/[ \t]+$/gm, '')}\n`;
};
if (import.meta.main) {
  checkFiles(
    execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { encoding: 'utf8' }
    )
      .split('\0')
      .filter(file => file && existsSync(file))
  );
  const output = generate();
  const path = 'THIRD_PARTY_NOTICES';
  if (process.argv.includes('--write')) {
    writeFileSync(path, output);
  } else if (readFileSync(path, 'utf8') !== output) {
    throw new Error('Run node scripts/licenses.mjs --write');
  }
}
