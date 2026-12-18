import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { addArgv } from '#cli/commands/integrations-dispatch.mjs';
import { buildProgram } from '#cli/index.mjs';
import { integrationKind } from '#integrations/catalog.mjs';
import {
  codeBlocksOf,
  headingsOf,
  pageSummaryOf,
} from '#scripts/docs/markdown.mjs';
import { navOf } from '#scripts/docs/nav.mjs';
import { buildSite } from '#scripts/docs/site.mjs';
import { ROOT, listFiles, readText } from '#test/repo.mjs';

/** @import { Command } from 'commander' */

const markdownFiles = await listFiles('docs', name => name.endsWith('.md'));
const pages = markdownFiles.filter(path => !path.includes('__tests__'));

/**
 * The `sh` lines of a page, continuations joined, each cut at a pipe, a
 * redirect, a list operator or a comment.
 *
 * @param {string} markdown - The page
 * @returns {string[][]} The words of each line
 */
const shellLines = markdown =>
  codeBlocksOf(markdown)
    .filter(block => block.lang === 'sh')
    .flatMap(block => block.code.replaceAll('\\\n', ' ').split('\n'))
    .map(line => (line.split(/\s(?:#|\||&&|;|>|2>)/)[0] ?? '').trim())
    .filter(Boolean)
    .map(line => line.split(/\s+/));

/**
 * Whether a word runs the CLI.
 *
 * @param {string} word - A shell word
 * @returns {boolean} True for `vespiary` and the checkout's entry point
 */
const isVespiary = word =>
  word === 'vespiary' || word.endsWith('bin/vespiary.mjs');

/**
 * Where the CLI's name is in a line: first, after variables and `sudo` and
 * its options, or anywhere it is followed by one of its commands, as in
 * `docker exec vespiary vespiary setup-code`. A user or container named
 * `vespiary` is not it.
 *
 * @param {string[]} words - The line's words
 * @param {Set<string>} commands - The CLI's top-level commands
 * @returns {number} Its index, -1 when the line does not run it
 */
const cliIndexOf = (words, commands) => {
  let index = words.findIndex(word => !/^\w+=/.test(word));

  if (words[index] === 'sudo') {
    index += 1;

    while ((words[index] ?? '').startsWith('-')) {
      // `-u vespiary` and `-iu vespiary` name a user.
      index += /^-\w*u$/.test(words[index] ?? '') ? 2 : 1;
    }
  }

  if (isVespiary(words[index] ?? '')) {
    return index;
  }

  return words.findIndex(
    (word, at) => isVespiary(word) && commands.has(words[at + 1] ?? '')
  );
};

/**
 * Follows a command's words down the subcommands, past their flags.
 *
 * @param {Command} program - The CLI
 * @param {string[]} words - The words after `vespiary`
 * @returns {{ chain: Command[], rest: string[], unknown: string[] }} The
 * commands it names, the words left, and the flags on the way that the
 * command before them lacks
 */
const resolve = (program, words) => {
  const chain = [program];
  /** @type {string[]} */
  const unknown = [];
  let index = 0;

  while (index < words.length) {
    const word = words[index] ?? '';
    const current = /** @type {Command} */ (chain.at(-1));

    if (word.startsWith('-')) {
      const flag = word.split('=')[0] ?? '';
      const option = current.options.find(
        item => item.long === flag || item.short === flag
      );

      if (!option && flag !== '--help') {
        unknown.push(flag);
      }

      const takesValue = option && !word.includes('=');

      index += takesValue && (option.required || option.optional) ? 2 : 1;
      continue;
    }

    const next = current.commands.find(
      sub => sub.name() === word || sub.aliases().includes(word)
    );

    if (!next) {
      break;
    }

    chain.push(next);
    index += 1;
  }

  return { chain, rest: words.slice(index), unknown };
};

/**
 * Commands that take any arguments and hand them to another command, by their
 * path: what that command gets, which has the flags to check.
 *
 * @type {Map<string, (words: string[]) => string[]>}
 */
const HAND_OFFS = new Map([
  [
    'integrations add',
    ([kind = '', ...rest]) => addArgv(integrationKind(kind), rest),
  ],
]);

/**
 * Follows a command's words as the CLI would, through a hand-off to the
 * command that gets them.
 *
 * @param {Command} program - The CLI
 * @param {string[]} words - The words after `vespiary`
 * @returns {ReturnType<typeof resolve>} What `resolve` finds, in the command
 * that gets the words
 */
const follow = (program, words) => {
  const found = resolve(program, words);
  const path = found.chain
    .slice(1)
    .map(command => command.name())
    .join(' ');
  const handOff = HAND_OFFS.get(path);

  if (!handOff) {
    return found;
  }

  const handed = resolve(program, handOff(found.rest));

  return { ...handed, unknown: [...found.unknown, ...handed.unknown] };
};

describe('the docs index', () => {
  it('lists every page once, in a section', async () => {
    const index = await readText('docs/README.md');
    const nav = navOf(index);
    const linked = nav.flatMap(section =>
      section.items.map(item => posix.normalize(posix.join('docs', item.href)))
    );
    const expected = pages.filter(path => path !== 'docs/README.md');

    for (const page of expected) {
      const count = linked.filter(path => path === page).length;

      assert.equal(count, 1, `${page} is in the index ${count} times`);
    }

    assert.deepEqual(
      nav.map(section => section.title),
      [
        'Getting started',
        'Guides',
        'Reference',
        'Deployment',
        'Security',
        'Contributing',
      ]
    );
  });
});

describe('every docs page', () => {
  for (const page of pages) {
    it(`${page} follows the template`, async () => {
      const markdown = await readText(page);
      const { title, description } = pageSummaryOf(markdown);
      const headings = headingsOf(markdown);

      assert.ok(title, 'its first line is its title');
      assert.ok(description, 'a description paragraph follows the title');
      assert.equal(
        headings.filter(heading => heading.level === 1).length,
        1,
        'one level-1 heading'
      );

      for (const [index, heading] of headings.entries()) {
        const previous = headings[index - 1]?.level ?? 1;

        assert.ok(
          heading.level <= previous + 1,
          `line ${heading.line} skips a heading level`
        );
      }
    });
  }
});

/** An unknown subcommand otherwise looks like a positional argument.
 * @param {ReturnType<typeof resolve>} found The parsed command
 * @returns {boolean} Whether a Git command group has an unrecognized argument
 */
function hasUnknownGitSubcommand({ chain, rest }) {
  return (
    chain[1]?.name() === 'git' &&
    Boolean(chain.at(-1)?.commands.length) &&
    rest.length > 0
  );
}

describe('the examples', () => {
  it('sets a host default for each bare-metal Git sign-in', async () => {
    const markdown = await readText('docs/deployment/bare-metal.md');
    const lines = shellLines(markdown);

    for (const host of ['github', 'gitlab']) {
      assert.ok(
        lines.some(
          words =>
            words.slice(0, 4).join(' ') === 'vespiary git accounts add' &&
            words.includes(host) &&
            words.includes('--cli-login') &&
            words.includes('--default')
        ),
        `missing default ${host} sign-in`
      );
    }
  });

  it('only show vespiary commands and flags that exist', async () => {
    const io = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      env: {},
      cwd: ROOT,
    };
    const program = buildProgram(io);
    const problems = [];

    const commands = new Set(
      program.commands.flatMap(command => [
        command.name(),
        ...command.aliases(),
      ])
    );

    for (const page of [...pages, 'README.md', 'CONTRIBUTING.md']) {
      const markdown = await readText(page);

      const inlineGit = Array.from(
        markdown.matchAll(/`vespiary git\s+[^`]+`/g),
        match => match[0].slice(1, -1).split(/\s+/)
      );

      for (const line of [...shellLines(markdown), ...inlineGit]) {
        const start = cliIndexOf(line, commands);

        if (start === -1) {
          continue;
        }

        const words = line.slice(start);
        const shown = words.join(' ');
        /** @type {ReturnType<typeof resolve>} */
        let found;

        try {
          found = follow(program, words.slice(1));
        } catch (error) {
          problems.push(`${page}: ${shown}: ${String(error)}`);
          continue;
        }

        const { chain, rest, unknown } = found;
        const command = chain.at(-1);
        const known = new Set(
          chain.flatMap(link => link.options.map(option => option.long))
        );

        for (const flag of unknown) {
          problems.push(`${page}: ${shown}: no ${flag} where it stands`);
        }

        if (hasUnknownGitSubcommand(found)) {
          problems.push(`${page}: ${shown}: unknown git subcommand ${rest[0]}`);
        }

        if (chain.length === 1) {
          problems.push(`${page}: ${shown}: no such command`);
          continue;
        }

        for (const word of rest.filter(item => item.startsWith('--'))) {
          const flag = word.split('=')[0] ?? '';

          if (!known.has(flag) && flag !== '--help') {
            problems.push(
              `${page}: ${shown}: ${command?.name()} has no ${flag}`
            );
          }
        }
      }
    }

    assert.deepEqual(problems, []);
  });
});

describe('the docs site', () => {
  it('builds, with no link that leads nowhere', async () => {
    await using out = await mkdtempDisposable(join(tmpdir(), 'vespiary-site-'));
    const count = await buildSite({ root: ROOT, out: out.path });

    assert.equal(count, pages.length);
  });
});
