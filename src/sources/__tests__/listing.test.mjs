import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseLongListing, parseSmbStat, sftpName } from '../listing.mjs';

// What smbclient 4.25 printed against Samba 4.23 for `readlink`, then
// `allinfo`, of one path each.
const ANSWERS = {
  folderLink: [
    '\\proj\\escape -> ../other',
    'altname: other',
    'create_time:    Fri Dec 18 00:47:35 2026 CET',
    'attributes: D (10)',
  ],
  fileLink: [
    '\\proj\\flink.txt -> ../other/c.txt',
    'altname: c.txt',
    'attributes:  (80)',
    'stream: [::$DATA], 2 bytes',
  ],
  danglingLink: [
    '\\proj\\dangling -> nowhere',
    'NT_STATUS_OBJECT_NAME_NOT_FOUND getting alt name for \\proj\\dangling',
  ],
  file: [
    'NT_STATUS_NOT_A_REPARSE_POINT readlink on file \\proj\\a.txt',
    'altname: a.txt',
    'attributes:  (80)',
    'stream: [::$DATA], 3 bytes',
  ],
  folder: [
    'NT_STATUS_NOT_A_REPARSE_POINT readlink on file \\proj\\sub',
    'altname: sub',
    'attributes: D (10)',
  ],
  missing: [
    'NT_STATUS_OBJECT_NAME_NOT_FOUND readlink on file \\proj\\missing',
    'NT_STATUS_OBJECT_NAME_NOT_FOUND getting alt name for \\proj\\missing',
  ],
  missingFolder: [
    'NT_STATUS_OBJECT_PATH_NOT_FOUND readlink on file \\proj\\nodir\\x',
    'NT_STATUS_OBJECT_PATH_NOT_FOUND getting alt name for \\proj\\nodir\\x',
  ],
  locked: [
    'NT_STATUS_ACCESS_DENIED readlink on file \\proj\\locked.txt',
    'altname: locked.txt',
    'attributes:  (80)',
  ],
  reparsePoint: [
    'NT_STATUS_IO_REPARSE_TAG_NOT_HANDLED readlink on file \\proj\\cloud',
    'altname: cloud',
    'attributes: A (420)',
  ],
  oldSmbclient: [
    "Server doesn't support UNIX CIFS calls.",
    'altname: a.txt',
    'attributes:  (80)',
  ],
};

/**
 * What the parser makes of one of the answers.
 *
 * @param {keyof typeof ANSWERS} name - The answer
 * @returns {ReturnType<typeof parseSmbStat>} The stat
 */
const stat = name => parseSmbStat(`${ANSWERS[name].join('\n')}\n`);

describe('parseSmbStat', () => {
  it('tells a link Samba follows from the folder or file it leads to', () => {
    assert.deepEqual(stat('folderLink'), { type: 'link' });
    assert.deepEqual(stat('fileLink'), { type: 'link' });
    assert.deepEqual(stat('danglingLink'), { type: 'link' });
    assert.deepEqual(stat('reparsePoint'), { type: 'link' });
    assert.deepEqual(stat('file'), { type: 'file' });
    assert.deepEqual(stat('folder'), { type: 'dir' });
  });

  it('takes a path for missing only when both answers say so', () => {
    assert.equal(stat('missing'), null);
    assert.equal(stat('missingFolder'), null);
    assert.deepEqual(stat('locked'), { type: 'other' });
    assert.deepEqual(stat('oldSmbclient'), { type: 'other' });
    assert.deepEqual(parseSmbStat(''), { type: 'other' });
  });
});

describe('sftpName', () => {
  it('reads letters outside ASCII, and nothing that could split a line', () => {
    assert.equal(
      sftpName(String.raw`r\303\244ksm \342\230\203.txt`),
      'räksm ☃.txt'
    );
    assert.equal(sftpName('ü 100%'), 'ü 100%');
    assert.equal(sftpName(String.raw`two\012lines`), String.raw`two\012lines`);
  });

  it('leaves names that are not UTF-8 as they were printed', () => {
    const name = String.raw`\303\274 b\344r.txt`;
    assert.equal(sftpName(name), name);
    const line = `-rw-r--r--    ? files    files           5 Dec 23 19:21 /srv/${name}`;
    assert.deepEqual(parseLongListing(line, sftpName), []);
    assert.equal(sftpName(String.raw`\357\273\277a`), '\uFEFFa');
  });

  it('shows such names in a listing', () => {
    const line = String.raw`-rw-r--r--    ? files    files           5 Dec 23 19:21 /srv/\303\274.txt`;
    assert.deepEqual(parseLongListing(line, sftpName), [
      { name: 'ü.txt', type: 'file', size: 5 },
    ]);
  });
});
