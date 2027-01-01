import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { DEFAULT_DENY } from '../constants.mjs';
import {
  absoluteSegments,
  checkDropName,
  clashName,
  deniedBy,
  isInside,
  relativeSegments,
  rootProblem,
} from '../guard.mjs';
import { protectedPathsOf } from '../node.mjs';

/**
 * The error code a call throws.
 *
 * @param {() => unknown} run - The call
 * @returns {string | undefined} The code
 */
const codeOf = run => {
  try {
    run();
  } catch (error) {
    return /** @type {any} */ (error).code;
  }

  return undefined;
};

describe('relativeSegments', () => {
  it('splits plain relative paths', () => {
    assert.deepEqual(relativeSegments('', 'linux'), []);
    assert.deepEqual(relativeSegments('.', 'linux'), []);
    assert.deepEqual(relativeSegments('a/b c/d.txt', 'linux'), [
      'a',
      'b c',
      'd.txt',
    ]);
  });

  const refusedEverywhere = [
    ['..', 'parent'],
    ['a/../b', 'parent in the middle'],
    ['a/./b', 'dot segment'],
    ['a//b', 'empty segment'],
    ['a/', 'trailing slash'],
    ['/etc/passwd', 'absolute'],
    ['C:/Windows', 'drive'],
    ['c:foo', 'drive-relative'],
    [String.raw`a\b`, 'backslash'],
    [String.raw`\\server\share`, 'UNC'],
    [String.raw`\\?\C:\x`, 'device path'],
    ['a\u0000b', 'NUL'],
    ['a\nb', 'newline'],
    ['x'.repeat(2000), 'too long'],
  ];

  for (const platform of /** @type {const} */ (['linux', 'darwin', 'win32'])) {
    for (const [path, why] of refusedEverywhere) {
      it(`refuses ${why} on ${platform}`, () => {
        assert.equal(
          codeOf(() => relativeSegments(path, platform)),
          'E_INVALID'
        );
      });
    }
  }

  const windowsOnly = [
    ['file.txt:stream', 'alternate data stream'],
    ['CON', 'device name'],
    ['nul.txt', 'device name with an extension'],
    ['a/COM1.log', 'COM port'],
    ['lpt9', 'LPT port'],
    ['name.', 'trailing dot'],
    ['name ', 'trailing space'],
    ['PROGRA~1/x', '8.3 short name'],
    ['a<b', 'reserved character'],
    ['a?b', 'wildcard'],
  ];

  for (const [path, why] of windowsOnly) {
    it(`refuses ${why} on Windows only`, () => {
      assert.equal(
        codeOf(() => relativeSegments(path, 'win32')),
        'E_INVALID'
      );
      assert.doesNotThrow(() => relativeSegments(path, 'linux'));
    });
  }
});

describe('deniedBy', () => {
  it('matches one segment anywhere and globs within a segment', () => {
    assert.equal(
      deniedBy(['a', '.ssh', 'id_rsa'], DEFAULT_DENY, 'linux'),
      '.ssh'
    );
    assert.equal(
      deniedBy(['keys', 'server.pem'], DEFAULT_DENY, 'linux'),
      '*.pem'
    );
    assert.equal(deniedBy(['.env.local'], DEFAULT_DENY, 'linux'), '.env.*');
    assert.equal(deniedBy(['docs', 'report.pdf'], DEFAULT_DENY, 'linux'), null);
  });

  it('matches multi-segment patterns only on consecutive segments', () => {
    assert.equal(
      deniedBy(['home', '.config', 'op', 'x'], DEFAULT_DENY, 'linux'),
      '.config/op'
    );
    assert.equal(
      deniedBy(['home', '.config', 'x', 'op'], DEFAULT_DENY, 'linux'),
      null
    );
    assert.equal(
      deniedBy(['Users', 'me', 'Library', 'Keychains'], DEFAULT_DENY, 'darwin'),
      'Library/Keychains'
    );
  });

  it('ignores case where the platform does', () => {
    assert.equal(deniedBy(['.SSH'], DEFAULT_DENY, 'win32'), '.ssh');
    assert.equal(deniedBy(['KEY.PEM'], DEFAULT_DENY, 'darwin'), '*.pem');
    assert.equal(deniedBy(['.SSH'], DEFAULT_DENY, 'linux'), null);
  });

  it('treats regex characters in patterns literally', () => {
    assert.equal(deniedBy(['a+b'], ['a+b'], 'linux'), 'a+b');
    assert.equal(deniedBy(['aab'], ['a+b'], 'linux'), null);
    assert.equal(deniedBy(['x'], ['/'], 'linux'), null);
  });
});

describe('isInside', () => {
  it('compares whole segments', () => {
    assert.ok(isInside('/a/b', '/a/b', 'linux'));
    assert.ok(isInside('/a/b', '/a/b/c', 'linux'));
    assert.ok(!isInside('/a/b', '/a/bc', 'linux'));
    assert.ok(!isInside('/a/b', '/a', 'linux'));
    assert.ok(!isInside('/a/b', '/a/b/../c', 'linux'));
    assert.ok(isInside('/a/b', '/a/b/..x', 'linux'));
  });

  it('handles Windows drives and case', () => {
    assert.ok(
      isInside(String.raw`C:\Share`, String.raw`c:\share\x.txt`, 'win32')
    );
    assert.ok(
      !isInside(String.raw`C:\Share`, String.raw`D:\Share\x.txt`, 'win32')
    );
    assert.ok(!isInside(String.raw`C:\Share`, String.raw`C:\Shared`, 'win32'));
    assert.ok(!isInside('/Users/a/Share', '/Users/a/share/x', 'linux'));
    assert.ok(isInside('/Users/a/Share', '/Users/a/share/x', 'darwin'));
  });
});

describe('rootProblem', () => {
  const where = {
    home: '/home/me',
    protectedPaths: ['/home/me/.vespiary', '/etc/vespiary/config.yaml'],
    deny: DEFAULT_DENY,
    platform: /** @type {const} */ ('linux'),
  };

  it('accepts a plain folder under the home', () => {
    assert.equal(rootProblem('/home/me/Vespiary/Outbox', where), null);
    assert.equal(rootProblem('/srv/share', where), null);
  });

  it('refuses the filesystem root, the home and its parents', () => {
    assert.match(String(rootProblem('/', where)), /filesystem root/);
    assert.match(String(rootProblem('/home/me', where)), /home folder/);
    assert.match(String(rootProblem('/home', where)), /home folder/);
  });

  it('refuses denied folders and Vespiary own files', () => {
    assert.match(String(rootProblem('/home/me/.ssh', where)), /deny pattern/);
    assert.match(
      String(rootProblem('/home/me/.vespiary/files', where)),
      /own files/
    );
    assert.match(String(rootProblem('/etc/vespiary', where)), /own files/);
  });

  it("counts a SQLite store outside the home among Vespiary's own files", () => {
    const own = protectedPathsOf(
      /** @type {any} */ ({
        config: {
          configFile: '/etc/vespiary/config.yaml',
          store: { driver: 'sqlite', url: '/srv/data/vespiary.db' },
        },
        paths: { home: '/home/me/.vespiary' },
      })
    );
    const shared = protectedPathsOf(
      /** @type {any} */ ({
        config: {
          configFile: null,
          store: { driver: 'postgres', url: 'postgres://db/vespiary' },
        },
        paths: { home: '/home/me/.vespiary' },
      })
    );

    assert.match(
      String(rootProblem('/srv/data', { ...where, protectedPaths: own })),
      /own files/
    );
    assert.ok(own.includes('/srv/data/vespiary.db-shm'));
    assert.deepEqual(shared, [
      '/home/me/.vespiary',
      join(homedir(), '.claude', 'projects'),
      join(homedir(), '.codex', 'sessions'),
    ]);
    // Sessions there hold private chats, so no share reaches them. These are
    // this machine's paths, so its platform's rules compare them.
    assert.match(
      String(
        rootProblem(join(homedir(), '.claude'), {
          ...where,
          home: homedir(),
          platform: process.platform,
          protectedPaths: shared,
        })
      ),
      /own files/
    );
  });

  it('refuses a Windows drive root and the profile folder', () => {
    const windows = {
      home: String.raw`C:\Users\me`,
      protectedPaths: [],
      deny: DEFAULT_DENY,
      platform: /** @type {const} */ ('win32'),
    };

    assert.match(String(rootProblem('D:\\', windows)), /root/);
    assert.match(String(rootProblem(String.raw`c:\users\ME`, windows)), /home/);
    assert.match(
      String(
        rootProblem(
          String.raw`C:\Users\me\AppData\Roaming\Microsoft\Protect`,
          windows
        )
      ),
      /deny/
    );
    assert.equal(rootProblem(String.raw`C:\Users\me\Vespiary`, windows), null);
  });
});

describe('absoluteSegments', () => {
  it('drops the root', () => {
    assert.deepEqual(absoluteSegments('/a/b', 'linux'), ['a', 'b']);
    assert.deepEqual(absoluteSegments(String.raw`C:\a\b`, 'win32'), ['a', 'b']);
  });
});

describe('checkDropName', () => {
  it('accepts a plain document name', () => {
    assert.equal(
      checkDropName('report.pdf', DEFAULT_DENY, 'linux'),
      'report.pdf'
    );
  });

  it('refuses paths, executables and denied names', () => {
    assert.equal(
      codeOf(() => checkDropName('a/b.pdf', DEFAULT_DENY, 'linux')),
      'E_INVALID'
    );
    assert.equal(
      codeOf(() => checkDropName('setup.EXE', DEFAULT_DENY, 'linux')),
      'E_FORBIDDEN'
    );
    assert.equal(
      codeOf(() => checkDropName('run.sh', DEFAULT_DENY, 'darwin')),
      'E_FORBIDDEN'
    );
    assert.equal(
      codeOf(() => checkDropName('a.pdf.lnk', DEFAULT_DENY, 'win32')),
      'E_FORBIDDEN'
    );
    assert.equal(
      codeOf(() => checkDropName('id_rsa', DEFAULT_DENY, 'linux')),
      'E_FORBIDDEN'
    );
    assert.equal(
      codeOf(() => checkDropName('trail.', DEFAULT_DENY, 'linux')),
      'E_INVALID'
    );
    assert.equal(
      codeOf(() => checkDropName(' lead', DEFAULT_DENY, 'linux')),
      'E_INVALID'
    );
    assert.equal(
      codeOf(() => checkDropName(`${'a'.repeat(201)}`, DEFAULT_DENY, 'linux')),
      'E_INVALID'
    );
  });
});

describe('clashName', () => {
  it('numbers before the extension', () => {
    assert.equal(clashName('report.pdf', 2), 'report (2).pdf');
    assert.equal(clashName('README', 1), 'README (1)');
  });
});
