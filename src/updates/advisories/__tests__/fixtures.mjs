/**
 * Advisories as OSV.dev and the Node.js security database answer, cut to
 * the fields Vespiary reads.
 */

/** @import { OsvVuln } from '../osv.mjs' */

/** @type {OsvVuln} */
export const GHSA = {
  id: 'GHSA-5xjx-9qx6-jcrv',
  summary:
    'Claude Code: TOCTOU Race in Edit Tool Allows File Writes Outside the Workspace',
  details: 'Claude Code validated Edit tool targets using point-in-time paths.',
  aliases: ['CVE-2026-88968'],
  modified: '2026-11-09T23:00:03.851745985Z',
  database_specific: { severity: 'HIGH', github_reviewed: true },
  affected: [
    {
      package: { name: '@anthropic-ai/claude-code', ecosystem: 'npm' },
      ranges: [
        {
          type: 'SEMVER',
          events: [{ introduced: '0' }, { fixed: '2.1.251' }],
        },
      ],
    },
  ],
  severity: [
    {
      type: 'CVSS_V4',
      score: 'CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:P/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    },
  ],
};

/** @type {OsvVuln} */
export const UBUNTU_GIT = {
  id: 'UBUNTU-CVE-2025-48384',
  details:
    'Git is a fast, scalable, distributed revision control system. When reading a config value, Git strips any trailing carriage return.',
  upstream: ['CVE-2025-48384'],
  modified: '2026-11-24T14:55:11.084342147Z',
  severity: [
    {
      type: 'CVSS_V3',
      score: 'CVSS:3.1/AV:N/AC:H/PR:L/UI:R/S:C/C:H/I:H/A:H',
    },
    { type: 'Ubuntu', score: 'high' },
  ],
  affected: [
    {
      package: { name: 'git', ecosystem: 'Ubuntu:Pro:16.04:LTS' },
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [{ introduced: '0' }, { fixed: '1:2.7.4-0ubuntu1.10+esm9' }],
        },
      ],
    },
    {
      package: { name: 'git', ecosystem: 'Ubuntu:24.04:LTS' },
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [{ introduced: '0' }, { fixed: '1:2.43.0-1ubuntu7.3' }],
        },
      ],
    },
  ],
};

/** @type {OsvVuln} */
export const DEBIAN_GIT = {
  id: 'DEBIAN-CVE-2025-48384',
  details: 'Git is a fast, scalable, distributed revision control system.',
  upstream: ['CVE-2025-48384'],
  severity: [
    {
      type: 'CVSS_V3',
      score: 'CVSS:3.1/AV:N/AC:H/PR:L/UI:R/S:C/C:H/I:H/A:H',
    },
  ],
  affected: [
    {
      package: { name: 'git', ecosystem: 'Debian:12' },
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [{ introduced: '0' }, { fixed: '1:2.39.5-0+deb12u3' }],
        },
      ],
      ecosystem_specific: { urgency: 'not yet assigned' },
    },
    {
      package: { name: 'git', ecosystem: 'Debian:13' },
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [{ introduced: '0' }, { fixed: '1:2.47.3-0+deb13u1' }],
        },
      ],
    },
  ],
};

/** A slice of `vuln/core/index.json`. */
export const CORE_INDEX = {
  1: {
    cve: ['CVE-2026-106072'],
    vulnerable: '22.x || 24.x || 26.x',
    patched: '^22.23.4 || ^24.22.1 || ^26.12.1',
    ref: 'https://nodejs.org/en/blog/vulnerability/october-2026-security-releases',
    description:
      'Improper certificate validation for non-canonical IPv4 hostnames',
    overview: 'A flaw in Node.js TLS hostname verification.',
    severity: 'high',
  },
  2: {
    cve: ['CVE-2025-1'],
    vulnerable: '20.x',
    patched: '^20.19.2',
    severity: 'medium',
  },
  3: {
    cve: [],
    vulnerable: '>=24.0.0 <24.13.0',
    patched: '',
    overview: 'An old flaw. Fixed long ago.',
    severity: 'low',
  },
  4: { cve: ['CVE-2025-2'], vulnerable: 'every version', patched: '' },
  5: { cve: ['CVE-2025-3'] },
  6: {
    cve: ['CVE-2025-27210'],
    vulnerable: '20.x || 22.x || 24.x',
    patched: '^20.19.4 || ^22.17.1 || ^24.22.0',
    description: 'Windows device names bypass path traversal protection',
    affectedEnvironments: ['win32'],
    severity: 'high',
  },
  7: {
    cve: [''],
    vulnerable: '>=25.0.0',
    patched: '^24.13.0',
    affectedEnvironments: ['all'],
    severity: 'medium',
  },
};

/** A notice for the same fix as `UBUNTU_GIT`, as OSV also lists it. */
export const USN_GIT = {
  id: 'USN-7626-1',
  modified: '2026-11-24T14:55:11Z',
  upstream: ['CVE-2025-48384', 'UBUNTU-CVE-2025-48384'],
  related: ['UBUNTU-CVE-2025-48384'],
};
