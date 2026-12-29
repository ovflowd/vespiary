import assert from 'node:assert/strict';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  checkFiles,
  checkLicense,
  notices,
  formatNotices,
} from '../licenses.mjs';

it('records each screenshot source and license once', async test => {
  const manifest = readFileSync('scripts/licenses.json', 'utf8');
  /** @type {Map<string, number>} */
  const counts = new Map();
  // Read keys before JSON.parse can discard a duplicate.
  for (const [, key, colon] of manifest.matchAll(
    /("(?:[^"\\]|\\.)*")(?:\s*(:))?/g
  )) {
    if (!colon) {
      continue;
    }
    const path = JSON.parse(key);
    if (path.startsWith('docs/assets/screenshots/')) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  const cleanup = ['after', 'before'].flatMap(stage =>
    ['desktop', 'phone'].flatMap(viewport =>
      ['dark', 'light'].map(theme => `${stage}-${viewport}-${theme}.png`)
    )
  );
  const prefix = 'docs/assets/screenshots/branch-cleanup/';
  const reviewed = new Set(cleanup.map(name => prefix + name));
  for (const name of cleanup) {
    await test.test(name, () => {
      assert.equal(counts.get(prefix + name), 1);
    });
  }
  await test.test('all other screenshot paths', () => {
    for (const [path, count] of counts) {
      if (!reviewed.has(path)) {
        assert.equal(count, 1, path);
      }
    }
  });
});

it('rejects unknown and incompatible licenses and unlisted assets or vendor files', () => {
  for (const license of ['NOASSERTION', 'AGPL-3.0-only', 'MIT OR Unknown']) {
    assert.throws(() => checkLicense('fixture', license), /review license/);
  }
  for (const file of [
    'web/custom.woff2',
    'logo.PNG',
    'vendor/unknown.js',
    'web/vendor/redoc/extra.js',
  ]) {
    assert.throws(() => checkFiles([file]), /asset source|vendor file/);
  }
});

it('ships the Markdown-it bundled dependency notices in the release', () => {
  const dir = 'web/vendor/markdown-it';
  checkFiles([`${dir}/THIRD_PARTY_NOTICES`]);
  const vendor = notices(dir).replaceAll(/[ \t]+$/gm, '');
  const release = readFileSync('THIRD_PARTY_NOTICES', 'utf8');
  assert.ok(release.includes(vendor));
  for (const [component, credit] of [
    ['@oxc-project/runtime', 'Sebastian McKenzie'],
    ['entities', 'Felix Böhm'],
    ['linkify-it', 'Vitaly Puzrin'],
    ['mdurl', 'Alex Kocharin'],
    ['punycode.js', 'Mathias Bynens'],
    ['rolldown', 'VoidZero Inc.'],
    ['uc.micro', 'Mathias Bynens'],
  ]) {
    const section = vendor
      .split('\n--------------------\n')
      .find(part => part.trimStart().startsWith(`${component}@`));
    assert.ok(section, component);
    assert.ok(section.includes(credit), component);
    assert.match(section, /hereby granted|redistribution and use/i);
  }
});

it('includes every license and notice in a dual-licensed package', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'licenses-'));
  const files = [
    'LICENSE-MIT',
    'LICENSE-APACHE',
    'licence-BSD.md',
    'COPYING.txt',
    'Notice-MIT.TXT',
    'UNLICENSE',
  ];
  for (const file of files) {
    writeFileSync(join(dir.path, file), `${file} text`);
  }
  assert.equal(
    notices(dir.path),
    files
      .filter(file => !file.startsWith('Notice'))
      .toSorted()
      .concat('Notice-MIT.TXT')
      .map(file => `${file} text`)
      .join('\n\n')
  );
});

it('rejects empty license files and a notice containing only the preamble', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'licenses-'));
  writeFileSync(join(dir.path, 'LICENSE-MIT'), '  ');
  writeFileSync(join(dir.path, 'package.json'), '{}');
  assert.throws(() => notices(dir.path), /Missing license text.*SPDX/);
  assert.throws(() => formatNotices([]), /Empty third-party notice/);
  assert.throws(() => formatNotices(['  ']), /Empty third-party notice/);
});

it('requires a manifest entry for every asset format and disguised binary', () => {
  for (const extension of 'png jpg jpeg gif webp avif apng jxl heic heif bmp tiff ico icns svg woff woff2 ttf otf ttc eot mp3 ogg wav mp4 webm pdf'.split(
    ' '
  )) {
    assert.throws(
      () => checkFiles([`sample.${extension}`]),
      /Missing asset source/
    );
  }
  using dir = mkdtempDisposableSync(join(tmpdir(), 'assets-'));
  const path = join(dir.path, 'renamed.txt');
  for (const bytes of [
    [65, 0, 66],
    [255, 254],
    [1, 2, 3],
  ]) {
    writeFileSync(path, Buffer.from(bytes));
    assert.throws(() => checkFiles([path]), /Missing asset source/);
  }
  writeFileSync(path, 'plain text');
  checkFiles([path]);
});

it('never accepts supplemental files alone, even for an MIT package', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'licenses-'));
  const manifest = join(dir.path, 'package.json');
  writeFileSync(manifest, JSON.stringify({ name: 'fixture', license: 'MIT' }));
  writeFileSync(join(dir.path, 'NOTICE'), 'credit');
  assert.throws(() => notices(dir.path), /Missing license text for fixture/);
  writeFileSync(join(dir.path, 'LICENSE'), 'terms');
  assert.equal(notices(dir.path), 'terms\n\ncredit');
  for (const file of ['ATTRIBUTION', 'AUTHORS', 'PATENTS']) {
    writeFileSync(join(dir.path, file), file);
  }
  assert.equal(
    notices(dir.path),
    'terms\n\nATTRIBUTION\n\nAUTHORS\n\ncredit\n\nPATENTS'
  );
});

it('collects a lone LICENSE-MIT', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'licenses-'));
  writeFileSync(join(dir.path, 'LICENSE-MIT'), 'MIT text');
  assert.equal(notices(dir.path), 'MIT text');
});

it('reads declared SPDX license paths but never promotes NOTICE', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'licenses-'));
  const manifest = join(dir.path, 'package.json');
  writeFileSync(join(dir.path, 'NOTICE'), 'credit');
  writeFileSync(
    manifest,
    JSON.stringify({ name: 'example', license: 'MIT', licenseFile: 'NOTICE' })
  );
  assert.throws(() => notices(dir.path), /Missing license text for example/);
  writeFileSync(join(dir.path, 'legal.txt'), 'terms');
  writeFileSync(
    manifest,
    JSON.stringify({
      name: 'example',
      license: 'MIT',
      licenseFile: 'legal.txt',
    })
  );
  assert.equal(notices(dir.path), 'terms\n\ncredit');
});
