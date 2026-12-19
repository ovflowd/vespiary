import assert from 'node:assert/strict';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  checkFiles,
  checkLicense,
  notices,
  formatNotices,
} from '../licenses.mjs';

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
