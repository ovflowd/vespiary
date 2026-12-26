import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '../git.mjs';
import { unlike } from '../landing-rule.mjs';

/** @typedef {string|undefined|{text:string,mode:string}} Version - One file, or none */

/** Git compares the end of a file in blocks of 1024 bytes, so with this one the
 * block below starts at the edge of the first. */
const long = `end ${'.'.repeat(1007)}\n`;

/** Both sides changed the file, mostly at the same place. Each row has the start
 * of the review, what the review showed, what the target has by now and what
 * would land.
 * @type {Record<string,{lands:boolean,versions:[Version,Version,Version,Version]}>} */
const cases = {
  'adds the rest next to a line the target has': {
    lands: true,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nz\n', 'a\nx\ny\nz\n'],
  },
  'keeps a later line of the target in between': {
    lands: true,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nt\nz\n', 'a\nx\nt\ny\nz\n'],
  },
  'finishes a replacement the target began': {
    lands: true,
    versions: ['o\np\n', 'x\nw\n', 'x\np\n', 'x\nw\n'],
  },
  'adds a line that the target also has once': {
    lands: true,
    versions: ['a\n', 'a\nsame\nb\n', 'a\nsame\n', 'a\nsame\nsame\nb\n'],
  },
  'adds an entry below one of the target, with blank lines between': {
    lands: true,
    versions: [
      '- o\n\n# 1\n',
      '- o\n\n- t\n  t2\n\n- w\n  w2\n\n# 1\n',
      '- o\n\n- t\n  t2\n\n# 1\n',
      '- o\n\n- t\n  t2\n\n- w\n  w2\n\n# 1\n',
    ],
  },
  'adds an entry above one of the target, with blank lines between': {
    lands: true,
    versions: [
      '- o\n\n# 1\n',
      '- o\n\n- w\n  w2\n\n- t\n  t2\n\n# 1\n',
      '- o\n\n- t\n  t2\n\n# 1\n',
      '- o\n\n- w\n  w2\n\n- t\n  t2\n\n# 1\n',
    ],
  },
  'drops a line of the target': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nt\nz\n', 'a\nx\ny\nz\n'],
  },
  'leaves out a reviewed line': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nz\n', 'a\nx\nz\n'],
  },
  'adds a line nobody reviewed': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nz\n', 'a\nx\ny\nn\nz\n'],
  },
  'adds the reviewed lines in another order': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nz\n', 'a\ny\nx\nz\n'],
  },
  'changes only spaces': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\ny\nz\n', 'a\nx\nz\n', 'a\nx\n y\nz\n'],
  },
  'leaves out punctuation': {
    lands: false,
    versions: ['a\nz\n', 'a\nx\n}\nz\n', 'a\nx\nz\n', 'a\nx\nz\n'],
  },
  'leaves out the final newline': {
    lands: false,
    versions: ['a\n', 'a\nx\ny\n', 'a\nx\n', 'a\nx\ny'],
  },
  'keeps a line the review removed': {
    lands: false,
    versions: ['a\nb\nc\n', 'x\n', 'a\nb\ny\n', 'a\nx\ny\n'],
  },
  'keeps a line the review removed, because the target moved it': {
    lands: false,
    versions: [
      'a\nold\nb\nc\nd\n',
      'a\nb\nc\nd\n',
      'a\nb\nc\nd\nold\n',
      'a\nb\nc\nd\nold\n',
    ],
  },
  'removes a brace that the target removed too, next to another block': {
    lands: true,
    versions: [
      'a {\n}\nb {\n}\nc\nd\ne\n',
      'b {\n}\nc\nd\nwanted\n',
      'b {\n}\nn {\n}\nc\nd\ne\n',
      'b {\n}\nn {\n}\nc\nd\nwanted\n',
    ],
  },
  'adds the same lines in the order of a clean merge, not of the review': {
    lands: false,
    versions: [
      'f {\n  end\n}\n',
      '  end\n\n  end\n}\n}\n',
      'f {\n  end\n  }\n}\n',
      '  end\n\n  end\n  }\n}\n}\n',
    ],
  },
  'adds a block that fits in two places, with a long end of the file': {
    lands: true,
    versions: [
      `{\n  a\n},\n{\n  b\n},\n${long}`,
      `{\n  a\n},\n{\n  new\n},\n{\n  b\n},\n${long}`,
      `{\n  a\n},\n{\n  b\n},\n${long}${'-'.repeat(100)}\n`,
      `{\n  a\n},\n{\n  new\n},\n{\n  b\n},\n${long}${'-'.repeat(100)}\n`,
    ],
  },
  'puts the reviewed line elsewhere': {
    lands: false,
    versions: [
      'a\nb\nc\n',
      'a\nx\ny\nb\nc\n',
      'a\nx\nb\nc\n',
      'a\nx\nb\nc\ny\n',
    ],
  },
  'completes a new file that landed in part': {
    lands: true,
    versions: [undefined, 'a\nb\n', 'a\n', 'a\nb\n'],
  },
  'leaves a line in a new file that the review did not show': {
    lands: false,
    versions: [undefined, 'a\nb\n', 'a\nold\n', 'a\nold\nb\n'],
  },
  'takes the reviewed mode': {
    lands: true,
    versions: [
      'a\n',
      { text: 'a\nx\ny\n', mode: '100755' },
      'a\nx\n',
      { text: 'a\nx\ny\n', mode: '100755' },
    ],
  },
  'leaves out the reviewed mode': {
    lands: false,
    versions: [
      'a\n',
      { text: 'a\nx\ny\n', mode: '100755' },
      'a\nx\n',
      'a\nx\ny\n',
    ],
  },
  'keeps a file the review removed': {
    lands: false,
    versions: ['a\n', undefined, 'a\nx\n', 'a\nx\n'],
  },
  'holds bytes that are not text': {
    lands: false,
    versions: ['a\n', 'a\nx\0\ny\n', 'a\nx\0\n', 'a\nx\0\ny\n'],
  },
  'holds bytes that are not UTF-8': {
    lands: false,
    versions: ['a\n', 'a\nx\xE8\ny\n', 'a\nx\xE9\n', 'a\nx\xE9\ny\n'],
  },
};

for (const [name, { lands, versions }] of Object.entries(cases)) {
  it(`${lands ? 'accepts' : 'refuses'} a landing that ${name}`, async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-diff-'));
    const identity = { NAME: 'Test', EMAIL: 'test@example.org' };
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home.path,
      ...Object.fromEntries(
        Object.entries(identity).flatMap(([key, value]) => [
          [`GIT_AUTHOR_${key}`, value],
          [`GIT_COMMITTER_${key}`, value],
        ])
      ),
    };
    /** @param {string[]} args - Git arguments
     * @param {any} [input] - Standard input
     * @returns {Promise<string>}
     */
    const run = async (args, input) => {
      const out = await git(args, { cwd: home.path, env, input });
      return out.trim();
    };
    await run(['init', '-q', '--bare']);
    /** @param {Version} version - Content
     * @param {string[]} [parents] - Commit below it
     * @returns {Promise<string>}
     */
    async function commit(version, parents = []) {
      const { text, mode } =
        typeof version === 'object'
          ? version
          : { text: version, mode: '100644' };
      let entry = '';
      if (text !== undefined) {
        const bytes = Buffer.from(text, 'latin1');
        const blob = await run(['hash-object', '-w', '--stdin'], bytes);
        entry = `${mode} blob ${blob}\tfile\n`;
      }
      const tree = await run(['mktree'], entry);
      const links = parents.flatMap(sha => ['-p', sha]);
      return run(['commit-tree', tree, ...links, '-m', 'version']);
    }
    const [start, reviewed, target, result] = versions;
    const fork = await commit(start);
    const head = await commit(reviewed, [fork]);
    const base = await commit(target, [fork]);
    const landed = await commit(result);
    const found = await unlike(
      (args, input) => git(args, { cwd: home.path, env, input }),
      { fork, head, base, result: landed }
    );
    assert.deepEqual([...found], lands ? [] : ['file']);
  });
}
