import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkPath,
  collisions,
  excluded,
  joinRemote,
  pathProblem,
  quoteCommandArg,
  quoteShellArg,
  rootProblem,
} from '../names.mjs';

describe('remote names', () => {
  it('accepts plain relative paths', () => {
    assert.equal(pathProblem('src/index.js'), null);
    assert.equal(pathProblem('a b/c d.txt'), null);
    assert.equal(pathProblem('..hidden'), null);
    assert.equal(checkPath('docs/x.md'), 'docs/x.md');
  });

  it('refuses names that could escape, collide with git or break a parser', () => {
    for (const [path, problem] of /** @type {[string, RegExp][]} */ ([
      ['', /empty/],
      ['/etc/passwd', /absolute/],
      ['a/../b', /\.\./],
      ['./a', /\. or \.\./],
      ['a//b', /empty/],
      ['.git/config', /\.git/],
      ['sub/.GIT/hooks', /\.git/],
      ['a\\b', /backslash/],
      ['say"hi"', /quote/],
      ['line\nbreak', /control/],
      ['nul\0byte', /control/],
    ])) {
      assert.match(String(pathProblem(path)), problem, path);
    }

    assert.match(String(pathProblem('a:b', { smb: true })), /Samba/);
    assert.equal(pathProblem('a:b'), null);
    assert.throws(() => checkPath('../x'), /unsafe remote path/);
  });

  it('checks roots, which may be absolute', () => {
    assert.equal(rootProblem('.'), null);
    assert.equal(rootProblem('/'), null);
    assert.equal(rootProblem('/srv/www/'), null);
    assert.match(String(rootProblem('/srv/../etc')), /\.\./);
  });

  it('finds names that collide by case or Unicode form', () => {
    assert.deepEqual(collisions(['A.txt', 'b', 'a.TXT']), ['a.TXT']);
    assert.deepEqual(collisions(['café', 'café']), ['café']);
    assert.deepEqual(collisions(['x', 'y']), []);
  });

  it('matches exclude globs at any depth or anchored', () => {
    assert.ok(excluded('node_modules/a/b.js', ['node_modules']));
    assert.ok(excluded('pkg/node_modules/x', ['node_modules']));
    assert.ok(excluded('logs/today.log', ['*.log']));
    assert.ok(excluded('build/out/a.o', ['build/**']));
    assert.ok(!excluded('src/build.js', ['/build']));
    assert.ok(!excluded('src/app.js', ['*.log', 'dist']));
  });

  it('joins and quotes for each parser', () => {
    assert.equal(joinRemote('.', 'a/b'), 'a/b');
    assert.equal(joinRemote('/srv/', 'a'), '/srv/a');
    assert.equal(joinRemote('/srv', ''), '/srv');
    assert.equal(quoteCommandArg('a b'), '"a b"');
    assert.throws(() => quoteCommandArg('a"b'), /unsafe/);
    assert.equal(quoteShellArg("it's"), "'it'\\''s'");
    assert.throws(() => quoteShellArg('a\nb'), /unsafe/);
  });
});
