import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  parseChangelog,
  releaseOrder,
  sectionsFor,
  updateReleases,
  upstreamVersion,
} from '../release-notes.mjs';

it('keeps fenced examples and accepts linked Keep a Changelog headings', () => {
  const rows = parseChangelog(
    '# History\r\n## [v1.2.3] - 2026-01-01\r\n~~~md\n## 0.1.0\n~~~\n## 1.0.0\n[1.2.3]: https://example.com/release'
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    version: '1.2.3',
    notes: '~~~md\n## 0.1.0\n~~~',
    date: '2026-01-01',
    url: 'https://example.com/release',
  });
  assert.deepEqual(parseChangelog('No versions yet'), []);
});

it('matches only security entries, preserving bullet continuations and heading boundaries', () => {
  const release = {
    version: '1.0.1',
    notes:
      '### Security\n- Restrict access\n  for guests\n- Rotate tokens\n### Fixed\n- Cosmetic\n- Patch CVE-2026-1234\n### Documentation\n- Examples',
  };
  assert.deepEqual(sectionsFor(release, 'GUEST', true), [
    { label: 'Security', source: '- Restrict access\n  for guests' },
  ]);
  assert.deepEqual(
    sectionsFor(release, '', true).map(row => row.source),
    [
      '- Restrict access\n  for guests\n- Rotate tokens',
      '- Patch CVE-2026-1234',
    ]
  );
  assert.deepEqual(sectionsFor(release, 'missing', false), []);
});

it('recognizes security fix headings and ignores incidental Security references', () => {
  const release = {
    version: '1.0.2',
    notes: [
      '### Security fixes',
      '- Restrict expired sessions',
      '### Fixed',
      '- Align the Security page tabs',
      '- Link to the [Security documentation](docs/security.md)',
      '- Address a security vulnerability in session handling',
    ].join('\n'),
  };
  assert.deepEqual(sectionsFor(release, '', true), [
    { label: 'Security', source: '- Restrict expired sessions' },
    {
      label: 'Fixed',
      source: '- Address a security vulnerability in session handling',
    },
  ]);
});

it('compares prereleases and excludes unknown labels from new versions', () => {
  assert.ok(releaseOrder('v1.0.0-rc.10', '1.0.0-rc.2') > 0);
  assert.ok(releaseOrder('1.0.0-rc.10', '1.0.0') < 0);
  assert.equal(releaseOrder('1.2.3+build', 'v1.2.3'), 0);
  assert.ok(Number.isNaN(releaseOrder('local', '1.0.0')));
});

it('limits updates to unique releases after installation through the selected target', () => {
  const rows = [
    '1.0.0',
    '1.1.0',
    '1.2.0-rc.1',
    '1.3.0',
    '1.2.0',
    'v1.1.0',
    'unknown',
  ].map(version => ({ version }));
  assert.deepEqual(updateReleases(rows, '1.0.0', '1.2.0'), [rows[4], rows[5]]);
  assert.deepEqual(updateReleases(rows, '1.2.0-rc.0', '1.2.0'), [
    rows[4],
    rows[2],
  ]);
  assert.deepEqual(updateReleases(rows, '1.2.0', '1.2.0'), [rows[4]]);
  assert.deepEqual(updateReleases(rows, '1.2.0', null), [rows[3]]);
  assert.deepEqual(updateReleases(rows, null, '1.0.0'), [rows[0]]);
});

it('reads the upstream version of a system package', () => {
  const rows = [{ version: '1.9.0' }, { version: '1.9.1' }];
  for (const [installed, latest] of [
    ['1.9.0-1', '1.9.1-1'],
    ['2:1.9.0-1ubuntu7.3+esm1', '2:1.9.1-0ubuntu1~24.04'],
    ['1.9.0-3.fc41', '1.9.1-1.fc41'],
  ]) {
    const [from, to] = [installed, latest].map(version =>
      upstreamVersion({ install: 'package' }, version)
    );
    assert.deepEqual(updateReleases(rows, from, to), [rows[1]]);
  }
  const prerelease = '0.3.0-rc.4';
  assert.equal(upstreamVersion({ install: 'package' }, prerelease), prerelease);
  assert.equal(upstreamVersion({ install: 'npm' }, '1.0.0-1'), '1.0.0-1');
  assert.equal(upstreamVersion({ install: 'package' }, null), undefined);
});
