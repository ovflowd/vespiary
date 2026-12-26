import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeChanges } from '#sources/summary.mjs';
import { approvalHeading } from '#sources/write-proposal.mjs';

import { writeLines } from '../../../components/change-list.mjs';
import { parseMarkdown } from '../../../components/markdown/parse.mjs';
import {
  childPath,
  fileProjectBody,
  gitImportBody,
  isFileProject,
  kindLabel,
  parentPath,
  pickedKey,
  preferredKey,
  projectNameFrom,
  remoteBody,
  remoteChanges,
  repoOf,
} from '../../../lib/project-sources.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { FileRemote } from '#sources/types.d.ts' */

describe('project sources helpers', () => {
  it("finds a repository's host, path and web page from any remote", () => {
    assert.deepEqual(repoOf('https://github.com/ovflowd/vespiary.git'), {
      host: 'github.com',
      path: 'ovflowd/vespiary',
      web: 'https://github.com/ovflowd/vespiary',
    });
    assert.deepEqual(repoOf('git@gitlab.com:group/sub/app.git'), {
      host: 'gitlab.com',
      path: 'group/sub/app',
      web: 'https://gitlab.com/group/sub/app',
    });
    assert.equal(
      repoOf('ssh://git@git.example.org:2222/team/site.git')?.web,
      'https://git.example.org/team/site'
    );
    assert.equal(repoOf('/srv/repos/site'), null);
    assert.equal(repoOf('https://git.example.org/'), null);
  });

  it('names a project as projects import does', () => {
    assert.equal(projectNameFrom('public/My Site'), 'my-site');
    assert.equal(projectNameFrom('org/repo.git'), 'repo');
    assert.equal(projectNameFrom('_tmp'), 'tmp');
    assert.equal(projectNameFrom(''), '');
  });

  it('walks folders', () => {
    assert.equal(childPath('', 'a'), 'a');
    assert.equal(childPath('a', 'b'), 'a/b');
    assert.equal(parentPath('a/b'), 'a');
    assert.equal(parentPath('a'), '');
  });

  it('labels kinds and tells file projects apart', () => {
    assert.equal(kindLabel('smb'), 'Samba');
    assert.equal(kindLabel('path'), 'local folder');
    assert.ok(isFileProject({ sourceKind: 'sftp' }));
    assert.ok(!isFileProject({ sourceKind: 'git' }));
  });

  it('builds the project body, leaving empty settings out', () => {
    const base = {
      path: '',
      name: ' site ',
      setupCommand: '',
      exclude: '',
      maxAgeMin: '',
      labels: [],
    };
    assert.deepEqual(fileProjectBody({ id: 'fr1', kind: 'smb' }, base), {
      name: 'site',
      sourceKind: 'smb',
      remote: 'fr1',
      source: '.',
    });
    assert.deepEqual(
      fileProjectBody(
        { id: 'fr1', kind: 'sftp' },
        {
          ...base,
          path: 'www',
          exclude: 'cache, *.log',
          maxAgeMin: '0',
          labels: ['lan'],
        }
      ),
      {
        name: 'site',
        sourceKind: 'sftp',
        remote: 'fr1',
        source: 'www',
        sync: { maxAgeMin: 0, exclude: ['cache', '*.log'] },
        labels: ['lan'],
      }
    );
  });

  it('sends the credential the kind takes', () => {
    const draft = {
      name: 'web',
      kind: 'sftp',
      host: ' files ',
      port: '2222',
      user: 'u',
      root: '',
      share: 'docs',
      domain: '',
      protection: 'encrypt',
      privateKey: 'KEY',
      password: 'pw',
    };
    assert.deepEqual(remoteBody(draft), {
      name: 'web',
      kind: 'sftp',
      host: 'files',
      user: 'u',
      port: 2222,
      privateKey: 'KEY',
    });
    assert.deepEqual(remoteBody({ ...draft, kind: 'smb', port: '' }), {
      name: 'web',
      kind: 'smb',
      host: 'files',
      user: 'u',
      share: 'docs',
      protection: 'encrypt',
      password: 'pw',
    });
  });

  it('changes only what was edited, and empties what may be empty', () => {
    assert.deepEqual(
      remoteChanges({ host: ' files ', port: '2222', password: ' pw ' }),
      { host: 'files', port: 2222, password: ' pw ' }
    );
    assert.deepEqual(remoteChanges({ port: '', root: '', domain: ' ' }), {
      port: null,
      root: '.',
      domain: null,
    });
  });

  it('builds the git import body', () => {
    const draft = {
      name: ' site ',
      branch: '',
      setupCommand: '',
      profile: 'gp1',
      labels: [],
      push: true,
      tools: false,
    };
    assert.deepEqual(
      gitImportBody({ id: 'ga1' }, { path: 'octo/site' }, draft),
      {
        account: 'ga1',
        repo: 'octo/site',
        name: 'site',
        profile: 'gp1',
        pushBranches: true,
        tools: false,
      }
    );
    assert.equal(
      gitImportBody(
        { id: 'ga1' },
        { path: 'x', url: 'git@h:o/x.git' },
        { ...draft, branch: 'dev' }
      ).repo,
      'git@h:o/x.git'
    );
  });

  it('offers ed25519 first and pins only a key the server offers', () => {
    const keys = [
      { type: 'ecdsa-sha2-nistp256', fingerprint: 'SHA256:ec' },
      { type: 'ssh-ed25519', fingerprint: 'SHA256:ed' },
    ];
    assert.equal(preferredKey(keys), 'SHA256:ed');
    assert.equal(preferredKey(keys.slice(0, 1)), 'SHA256:ec');
    assert.equal(preferredKey([]), '');
    assert.equal(
      pickedKey(keys, { chosen: 'SHA256:ec', pasted: '' }),
      'SHA256:ec'
    );
    assert.equal(
      pickedKey(keys, { chosen: 'SHA256:ec', pasted: ' SHA256:ed ' }),
      'SHA256:ed'
    );
    assert.equal(
      pickedKey(keys, { chosen: 'SHA256:ec', pasted: 'SHA256:no' }),
      null
    );
  });
});

describe('write-back approvals in the dashboard', () => {
  it('renders adds, changes and deletes apart, and names never as links', () => {
    const { text } = describeChanges(
      {
        changes: [
          { path: 'new/[x](https://evil.example).md', action: 'add' },
          { path: '*bold* ~~gone~~', action: 'modify' },
          { path: 'old.txt', action: 'delete' },
          { path: 'a`b', action: 'delete' },
        ],
        skipped: [{ path: 'current', reason: 'symbolic link' }],
      },
      2000
    );
    const blocks = parseMarkdown(text);

    assert.equal(blocks.length, 1, 'one paragraph, no list');
    const [paragraph] = blocks;
    assert.equal(paragraph?.kind, 'p');
    const inline = paragraph?.kind === 'p' ? paragraph.children : [];
    const words = inline
      .filter(node => node.kind === 'text')
      .map(node => node.text)
      .join('');
    const code = inline.flatMap(node =>
      node.kind === 'code_inline' ? [node.text] : []
    );

    assert.ok(
      !inline.some(
        node =>
          !['text', 'code_inline', 'softbreak', 'hardbreak'].includes(node.kind)
      ),
      'no link, emphasis or strikethrough'
    );
    assert.deepEqual(code, [
      'old.txt',
      'a`b',
      'new/[x](https://evil.example).md',
      '*bold* ~~gone~~',
      'current',
    ]);
    assert.match(words, /delete: .*delete: .*add: .*change: .*not written: /su);
    assert.equal(
      inline.filter(
        node => node.kind === 'softbreak' || node.kind === 'hardbreak'
      ).length,
      5,
      'each change on its own line'
    );
  });

  it('cuts a long folder inside its code span, so the list stays code', () => {
    // A valid project folder: no part over 255, all of it under 1024.
    const source = ['a', 'b', 'c'].map(letter => letter.repeat(200)).join('/');
    const heading = approvalHeading(
      /** @type {FileRemote} */ ({ name: 'box' }),
      {
        project: /** @type {Project} */ ({
          name: 'site',
          source,
        }),
        jobId: 'j_123',
        title: `fix ${'the config '.repeat(20)}`,
      }
    );
    const { text } = describeChanges(
      {
        changes: [
          { path: 'old/config.yml', action: 'delete' },
          { path: '[release notes](https://evil.example/x)', action: 'add' },
          { path: '**important**.md', action: 'modify' },
        ],
        skipped: [],
      },
      2000 - heading.length - 1
    );
    const [paragraph] = parseMarkdown(`${heading}\n${text}`);
    const inline = paragraph?.kind === 'p' ? paragraph.children : [];
    const code = inline.flatMap(node =>
      node.kind === 'code_inline' ? [node.text] : []
    );
    const words = inline
      .filter(node => node.kind === 'text')
      .map(node => node.text)
      .join('');

    assert.ok(
      !inline.some(
        node =>
          !['text', 'code_inline', 'softbreak', 'hardbreak'].includes(node.kind)
      ),
      'no link or emphasis'
    );
    assert.equal(code.length, 5);
    assert.match(code[0] ?? '', /^box:a{56}…c{139}$/u);
    assert.equal(code[0]?.length, 200);
    assert.match(code[1] ?? '', /^fix the config .*…$/u);
    assert.deepEqual(code.slice(2), [
      'old/config.yml',
      '[release notes](https://evil.example/x)',
      '**important**.md',
    ]);
    assert.match(words, /1 to delete.*delete: .*add: .*change: /su);
  });
});

describe('write-back change lists in the dashboard', () => {
  it('lists every change, deletes first, then what is not written', () => {
    const changes = Array.from({ length: 30 }, (_, index) => ({
      path: `page-${index}.html`,
      action: 'add',
    }));

    const lines = writeLines({
      changes: [
        ...changes,
        { path: 'index.html', action: 'modify' },
        { path: 'old.txt', action: 'delete' },
      ],
      skipped: [{ path: 'current', reason: 'symbolic link' }],
    });

    assert.equal(lines.length, 33);
    assert.deepEqual(lines[0], { verb: 'delete', path: 'old.txt' });
    assert.deepEqual(lines[30], { verb: 'add', path: 'page-29.html' });
    assert.deepEqual(lines[31], { verb: 'change', path: 'index.html' });
    assert.deepEqual(lines[32], {
      verb: 'not written',
      path: 'current',
      note: 'symbolic link',
    });
  });
});
