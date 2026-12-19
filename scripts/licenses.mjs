import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

/** @param {string} path - Repository path */
const read = path => readFileSync(path, 'utf8').trim();
/** @param {string} path - JSON file */
const json = path => JSON.parse(read(path));
const policy = json('scripts/licenses.json');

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
      checkLicense(file, asset.license);
    }
  }
};
const vendors = [
  'web/vendor/redoc',
  'web/js/vendor/simple-icons',
  'web/js/vendor/libphonenumber',
];

/** Collect distributed license files, including notices embedded in READMEs.
 * @param {string} dir - Package directory
 */
export const notices = dir => {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => file.name)
    .toSorted();
  /** @type {string[]} */
  const texts = [];
  /** @type {string[]} */
  const supplements = [];
  for (const file of files) {
    const match =
      /^(?:(licen[cs]e|copying|notice|unlicense)|copyright|third_party_licenses)(?:-[\w.-]+|\.(?:md|txt|apache))?$/i.exec(
        file
      );
    if (match) {
      const text = read(`${dir}/${file}`);
      if (text) {
        const target = match[1] ? texts : supplements;
        target.push(text);
      }
    }
  }
  if (!texts.length) {
    const doc = files.find(file => /^readme\.md$/i.test(file));
    const embedded =
      doc &&
      read(`${dir}/${doc}`).match(
        /Copyright \(c\)[^]*Permission is hereby granted[^]*/i
      );
    const { name, version, license } = files.includes('package.json')
      ? json(`${dir}/package.json`)
      : {};
    const credit = policy.mitCredits[`${name}@${version}`];
    if (!embedded && (!credit || license !== 'MIT')) {
      throw new Error(
        `Missing license text for ${dir}${license ? '' : ' and no declared SPDX license'}`
      );
    }
    texts.unshift(
      embedded?.[0] ??
        `${credit}\n${read('LICENSE').slice(read('LICENSE').indexOf('Permission is hereby'))}`
    );
  }
  return [...texts, ...supplements].join('\n\n');
};

/** Generate offline from a clean npm ci installation. */
const generate = () => {
  const parts = [];
  for (const [dir, entry] of Object.entries(
    json('package-lock.json').packages
  )) {
    checkLicense(dir, entry.license);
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
    parts.push(
      `${dir} — ${info.package}@${info.version} (${info.license})\n${notices(dir)}`
    );
  }
  return formatNotices(parts);
};

/** @param {string[]} parts - Collected notices without the preamble
 */
export const formatNotices = parts => {
  const header = [
    'Third-party notices for Vespiary',
    'Catalogue facts: https://ollama.com/library and https://huggingface.co/mlx-community. System fonts. No marketplace feed.',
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
    execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
  );
  const output = generate();
  const path = 'THIRD_PARTY_NOTICES';
  if (process.argv.includes('--write')) {
    writeFileSync(path, output);
  } else if (readFileSync(path, 'utf8') !== output) {
    throw new Error('Run node scripts/licenses.mjs --write');
  }
}
