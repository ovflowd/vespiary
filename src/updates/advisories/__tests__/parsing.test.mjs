import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fakeSystem } from '../../__tests__/fake-system.mjs';
import { ADVISORY_LINK } from '../constants.mjs';
import { cvss3Score, ratingOf } from '../cvss.mjs';
import { debSource, osvEcosystem, parseOsRelease } from '../ecosystem.mjs';
import { nodeCoreAdvisories } from '../node-core.mjs';
import { toAdvisory } from '../osv.mjs';
import { fixInAnotherLine, lowestInLine, satisfies } from '../semver-range.mjs';
import { firstSentence, ranked, severityOf, summaryOf } from '../text.mjs';
import { CORE_INDEX, GHSA, UBUNTU_GIT, DEBIAN_GIT } from './fixtures.mjs';

/** @import { AdvisoryTarget } from '../types.d.ts' */

/**
 * A target for a package version.
 *
 * @param {string} ecosystem - OSV's ecosystem
 * @param {string} name - The package
 * @param {string} version - The version
 * @returns {AdvisoryTarget} The target
 */
const osvTarget = (ecosystem, name, version) => ({
  itemId: 'x',
  source: 'osv',
  ecosystem,
  name,
  version,
  key: `osv|${ecosystem}|${name}|${version}`,
});

describe('Node.js core ranges', () => {
  it('reads the ranges the security database uses', () => {
    assert.equal(satisfies('24.12.0', '22.x || 24.x || 26.x'), true);
    assert.equal(satisfies('25.1.0', '22.x || 24.x || 26.x'), false);
    assert.equal(
      satisfies('24.22.1', '^22.23.4 || ^24.22.1 || ^26.12.1'),
      true
    );
    assert.equal(
      satisfies('24.22.0', '^22.23.4 || ^24.22.1 || ^26.12.1'),
      false
    );
    assert.equal(satisfies('25.0.0', '^24.22.1'), false);
    assert.equal(satisfies('0.10.48', '^0.10.48'), true);
    assert.equal(satisfies('0.11.0', '^0.10.48'), false);
    assert.equal(satisfies('10.9.0', '>= 10.9.0'), true);
    assert.equal(satisfies('10.99.0', '<= 10'), true);
    assert.equal(satisfies('11.0.0', '<= 10'), false);
    assert.equal(satisfies('6.1.5', '>=6.0.0 <6.2.0 || 5.x'), true);
    assert.equal(satisfies('6.2.0', '>=6.0.0 <6.2.0 || 5.x'), false);
    assert.equal(satisfies('8.5.0', '8.5.0'), true);
    assert.equal(satisfies('9.7.3', ' 9.7.x || 10.x'), true);
    assert.equal(satisfies('v24.12.0', ' 24.x'), true);
    assert.equal(satisfies('24.1.0', '~24.1.0'), true);
    assert.equal(satisfies('24.2.0', '~24.1.0'), false);
  });

  it('claims nothing for a range or version it cannot read', () => {
    assert.equal(satisfies('24.12.0', 'latest'), null);
    assert.equal(satisfies('not-a-version', '24.x'), null);
    for (const range of ['24.x.bad', '24.*.', '24.x.x.x', '>=24.x.bad <25']) {
      assert.equal(satisfies('24.3.0', range), null, range);
    }
    assert.equal(satisfies('24.3.0', '24.x.x'), true);
  });

  it('takes the strongest lower bound of a set as its fix', () => {
    for (const [range, fixed] of [
      ['>=24.0.0 >=24.2.0', '24.2.0'],
      ['>=24.0.0 =24.2.0', '24.2.0'],
      ['>24.1.0 <25', '24.1.1'],
      ['>=24.0.0 >24.1.0', '24.1.1'],
    ]) {
      assert.equal(lowestInLine('24.0.0', range), fixed, range);
      assert.equal(fixInAnotherLine('23.0.0', range), fixed, range);
    }
    // A set that allows nothing names no fix.
    assert.equal(lowestInLine('24.0.0', '>24.1.0 <24.1.1'), null);
  });

  it('finds the fixed version in the installed line', () => {
    assert.equal(
      lowestInLine('24.12.0', '^22.23.4 || ^24.22.1 || ^26.12.1'),
      '24.22.1'
    );
    assert.equal(lowestInLine('25.1.0', '^24.22.1 || ^26.12.1'), null);
  });

  it('finds the fix in another line when the installed one has none', () => {
    assert.equal(fixInAnotherLine('25.1.0', '^24.22.1 || ^26.12.1'), '26.12.1');
    assert.equal(
      fixInAnotherLine('25.2.0', '^20.19.6 || ^22.21.2 || ^24.11.1'),
      '24.11.1'
    );
    assert.equal(fixInAnotherLine('25.2.0', 'latest'), null);
  });
});

describe('CVSS', () => {
  it('scores 3.x vectors as the specification does', () => {
    assert.equal(
      cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'),
      9.8
    );
    assert.equal(
      cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N'),
      6.1
    );
    assert.equal(cvss3Score('CVSS:3.1/AV:N/AC:H/PR:L/UI:R/S:C/C:H/I:H/A:H'), 8);
    assert.equal(cvss3Score('CVSS:3.0/AV:L/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N'), 0);
  });

  it('leaves CVSS 4.0 and broken vectors unscored', () => {
    assert.equal(
      cvss3Score('CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:P/VC:H/VI:H/VA:H'),
      null
    );
    assert.equal(cvss3Score('CVSS:3.1/AV:Q'), null);
  });

  it('rates scores', () => {
    assert.equal(ratingOf(9.8), 'critical');
    assert.equal(ratingOf(7), 'high');
    assert.equal(ratingOf(4), 'medium');
    assert.equal(ratingOf(0.1), 'low');
    assert.equal(ratingOf(0), null);
  });
});

describe('text', () => {
  it('maps each database severity word to one of its own', () => {
    assert.equal(severityOf('MODERATE'), 'medium');
    assert.equal(severityOf('high'), 'high');
    assert.equal(severityOf('low**'), 'low');
    assert.equal(severityOf('unimportant'), 'negligible');
    assert.equal(severityOf('not yet assigned'), null);
    assert.equal(severityOf(3), null);
  });

  it('keeps one short line of a summary', () => {
    assert.equal(summaryOf(' a\u0007\nb  c '), 'a b c');
    assert.equal(summaryOf('x'.repeat(300))?.length, 200);
    assert.equal(summaryOf(''), null);
    assert.equal(
      firstSentence('A crafted URL crashes it. More words.\n\nMore.'),
      'A crafted URL crashes it.'
    );
    assert.equal(
      firstSentence(
        'Git is a fast revision control system. When reading a config value, Git strips CR.'
      ),
      'When reading a config value, Git strips CR.'
    );
    assert.equal(
      firstSentence('Git is a fast revision control system.'),
      'Git is a fast revision control system.'
    );
  });

  it('ranks fixable and severe advisories first', () => {
    const base = {
      aliases: [],
      score: null,
      cvss: null,
      summary: null,
      url: 'https://osv.dev/vulnerability/A',
    };
    const order = ranked([
      { ...base, id: 'A', severity: 'critical', fixed: null },
      { ...base, id: 'B', severity: 'low', fixed: '1' },
      { ...base, id: 'C', severity: 'high', fixed: '1' },
      { ...base, id: 'D', severity: null, fixed: '1' },
    ]).map(entry => entry.id);
    assert.deepEqual(order, ['C', 'B', 'D', 'A']);
  });
});

describe('ecosystems', () => {
  it('names the OSV ecosystem of Debian and Ubuntu releases', () => {
    const noble = parseOsRelease(
      'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nVERSION="24.04.1 LTS (Noble Numbat)"\n'
    );
    assert.equal(osvEcosystem(noble), 'Ubuntu:24.04:LTS');
    assert.equal(
      osvEcosystem({ ID: 'ubuntu', VERSION_ID: '24.10' }),
      'Ubuntu:24.10'
    );
    assert.equal(
      osvEcosystem({ ID: 'ubuntu', VERSION_ID: '23.04' }),
      'Ubuntu:23.04'
    );
    assert.equal(osvEcosystem({ ID: 'debian', VERSION_ID: '12' }), 'Debian:12');
    assert.equal(osvEcosystem({ ID: 'debian' }), null);
    assert.equal(
      osvEcosystem({ ID: 'linuxmint', ID_LIKE: 'ubuntu', VERSION_ID: '22' }),
      null
    );
  });

  it('maps a binary package to its source package and version', async () => {
    const format =
      '-f=${db:Status-Abbrev}\t${Version}\t${source:Package}\t${source:Version}\n';
    const deps = fakeSystem({
      commands: {
        [`dpkg-query -W ${format} openssh-client`]: {
          stdout: 'ii \t1:9.6p1-3ubuntu13.5\topenssh\t1:9.6p1-3ubuntu13.5\n',
        },
        [`dpkg-query -W ${format} docker-ce`]: {
          stdout: 'un \t\tdocker-ce\t\n',
        },
        [`dpkg-query -W ${format} docker.io`]: {
          stdout: 'ii \t24.0.7-0ubuntu4+b1\tdocker.io\t24.0.7-0ubuntu4\n',
        },
      },
    });
    const openssh = await debSource(
      deps,
      ['openssh-client'],
      '1:9.6p1-3ubuntu13.5'
    );
    const docker = await debSource(
      deps,
      ['docker-ce', 'docker.io'],
      '24.0.7-0ubuntu4+b1'
    );
    const other = await debSource(deps, ['openssh-client'], '1:9.0');

    assert.deepEqual(openssh, {
      name: 'openssh',
      version: '1:9.6p1-3ubuntu13.5',
    });
    assert.deepEqual(docker, { name: 'docker.io', version: '24.0.7-0ubuntu4' });
    assert.equal(other, null);
  });
});

describe('OSV advisories', () => {
  it('reads a GitHub advisory for an npm package', () => {
    const advisory = toAdvisory(
      GHSA,
      osvTarget('npm', '@anthropic-ai/claude-code', '2.1.0')
    );
    assert.deepEqual(advisory, {
      id: 'GHSA-5xjx-9qx6-jcrv',
      aliases: ['CVE-2026-88968'],
      severity: 'high',
      score: null,
      cvss: 'CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:P/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
      summary:
        'Claude Code: TOCTOU Race in Edit Tool Allows File Writes Outside the Workspace',
      fixed: '2.1.251',
      url: 'https://osv.dev/vulnerability/GHSA-5xjx-9qx6-jcrv',
    });
  });

  it("reads an Ubuntu advisory with the fix of the host's own release", () => {
    const advisory = toAdvisory(
      UBUNTU_GIT,
      osvTarget('Ubuntu:24.04:LTS', 'git', '1:2.43.0-1ubuntu7')
    );
    assert.equal(advisory.severity, 'high');
    assert.equal(advisory.score, 8);
    assert.equal(advisory.fixed, '1:2.43.0-1ubuntu7.3');
    assert.deepEqual(advisory.aliases, ['CVE-2025-48384']);
    assert.equal(
      advisory.summary,
      'When reading a config value, Git strips any trailing carriage return.'
    );
  });

  it("uses Debian's urgency, else the CVSS rating", () => {
    const advisory = toAdvisory(
      DEBIAN_GIT,
      osvTarget('Debian:12', 'git', '1:2.39.2-1.1')
    );
    assert.equal(advisory.fixed, '1:2.39.5-0+deb12u3');
    assert.equal(advisory.severity, 'high');
    const urgent = toAdvisory(
      {
        ...DEBIAN_GIT,
        affected: [
          {
            ...DEBIAN_GIT.affected?.[0],
            ecosystem_specific: { urgency: 'low' },
          },
        ],
      },
      osvTarget('Debian:12', 'git', '1:2.39.2-1.1')
    );
    assert.equal(urgent.severity, 'low');
  });

  it('has no fix where none is published yet', () => {
    const advisory = toAdvisory(
      {
        id: 'UBUNTU-CVE-2018-1000021',
        affected: [
          {
            package: { name: 'git', ecosystem: 'Ubuntu:24.04:LTS' },
            ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }],
          },
        ],
      },
      osvTarget('Ubuntu:24.04:LTS', 'git', '1:2.43.0-1ubuntu7')
    );
    assert.equal(advisory.fixed, null);
    assert.equal(advisory.summary, null);
  });
});

/**
 * The ids of the core advisories of Node.js 24.4.0 on a platform.
 *
 * @param {string} platform - Such as `linux`
 * @returns {string[]} The ids
 */
const ids = platform =>
  nodeCoreAdvisories(CORE_INDEX, '24.4.0', platform).map(entry => entry.id);

describe('Node.js core advisories', () => {
  it('lists only what affects the installed version, with the fix of its line', () => {
    const found = nodeCoreAdvisories(CORE_INDEX, '24.12.0');
    assert.deepEqual(
      found.map(entry => [entry.id, entry.fixed, entry.severity]),
      [
        ['CVE-2026-106072', '24.22.1', 'high'],
        ['NSWG-CORE-3', null, 'low'],
      ]
    );
    assert.equal(
      found[0]?.url,
      'https://nodejs.org/en/blog/vulnerability/october-2026-security-releases'
    );
    assert.equal(
      found[1]?.url,
      'https://github.com/nodejs/security-wg/blob/main/vuln/core/3.json'
    );
    assert.deepEqual(nodeCoreAdvisories(CORE_INDEX, '24.22.1'), []);
  });

  it('leaves out advisories of other platforms', () => {
    assert.deepEqual(ids('linux'), ['CVE-2026-106072', 'NSWG-CORE-3']);
    assert.deepEqual(ids('win32'), [
      'CVE-2026-106072',
      'NSWG-CORE-3',
      'CVE-2025-27210',
    ]);
  });

  it('gives an end-of-life line the fix of another, and never an empty id', () => {
    const [entry] = nodeCoreAdvisories(CORE_INDEX, '25.2.0', 'linux');

    assert.equal(entry?.id, 'NSWG-CORE-7');
    assert.equal(entry?.fixed, '24.13.0');
    assert.equal(
      entry?.url,
      'https://github.com/nodejs/security-wg/blob/main/vuln/core/7.json'
    );
  });
});

describe('advisory links', () => {
  it('match only advisory pages, whole', () => {
    for (const url of [
      'https://osv.dev/vulnerability/GHSA-5xjx-9qx6-jcrv',
      'https://osv.dev/vulnerability/UBUNTU-CVE-2025-48384',
      'https://nodejs.org/en/blog/vulnerability/may-2025-security-releases/',
      'https://nodejs.org/en/blog/vulnerability/october-2026-security-releases#cve',
      'https://github.com/nodejs/security-wg/blob/main/vuln/core/3.json',
    ]) {
      assert.match(url, ADVISORY_LINK);
    }

    for (const url of [
      'https://github.com/nodejs/security-wg/../../attacker/phish',
      'https://github.com/nodejs/security-wg/%2e%2e/%2e%2e/evil/repo',
      'https://osv.dev/vulnerability/GHSA-1/../../x',
      'https://osv.dev/vulnerability/%2e%2e',
      'https://nodejs.org/en/about',
      'https://nodejs.org//evil.example/blog/vulnerability/x',
    ]) {
      assert.doesNotMatch(url, ADVISORY_LINK);
    }
  });
});
