import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { affected, changes, comparisonBase, git } from './affected.mjs';

/**
 * @param {string} line - Summary output
 * @returns {boolean} Whether the output can take more.
 */
const printLine = line => process.stdout.write(`${line}\n`);

const output = resolve('.build/visual');
const now = String(Date.now());
const report = z.object({
  testResults: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      message: z.string(),
      assertionResults: z.array(
        z.object({
          fullName: z.string(),
          status: z.string(),
          meta: z.object({
            visual: z
              .object({ image: z.string(), changed: z.boolean().optional() })
              .optional(),
          }),
        })
      ),
    })
  ),
});

/**
 * Leaves out what cannot change a story, or most changes would select all of
 * them. Packages cannot show a difference: both trees use the same ones.
 * @param {string[]} paths - Changed files
 * @returns {string[] | null} Story files, null for all of them
 */
export function select(paths) {
  const visible = paths.filter(
    path =>
      /^(\.storybook|src|web)\//.test(path) &&
      !/(\.md|\.d\.ts|\.test\.mjs)$|^src\/(.*\/)?__tests__\//.test(path)
  );
  if (!visible.length) {
    return [];
  }
  // A style sheet can change how any story looks.
  if (visible.some(path => path.endsWith('.css'))) {
    return null;
  }
  return affected(visible)?.['test:storybook'] ?? null;
}

/**
 * @param {z.infer<typeof report>} data - Vitest's report of one tree
 * @param {string} side - Where a failure happened
 * @returns {{ stories: Map<string, { file: string; ok: boolean; changed?: boolean; }>; broken: Set<any>; failed: string[]; }} The stories of the run by name.
 */
function read({ testResults }, side) {
  /** @type {Map<string, { file: string, ok: boolean, changed?: boolean }>} */
  const stories = new Map();
  const broken = new Set();
  const failed = [];
  for (const { name, status, message, assertionResults } of testResults) {
    const file = basename(name);
    for (const { fullName, status: result, meta } of assertionResults) {
      const ok = result !== 'failed';
      if (!ok) {
        failed.push(`${side}: ${meta.visual?.image ?? fullName}`);
      }
      if (meta.visual) {
        const { image, changed } = meta.visual;
        stories.set(image, { file, ok, changed });
      }
    }
    if (status === 'failed' && !assertionResults.length) {
      broken.add(file);
      failed.push(`${side}: ${file}: ${message.split('\n', 1)[0]}`);
    }
  }
  return { stories, broken, failed };
}

/**
 * A story that fails on one side is a failure there, not a new or a removed
 * story on the other.
 * @param {ReturnType<typeof read>} side - Stories to list
 * @param {ReturnType<typeof read>} other - Stories to leave out
 * @returns {string[]} The stories only one side failed.
 */
const only = (side, other) =>
  [...side.stories]
    .filter(
      ([image, { file, ok }]) =>
        ok && !other.stories.has(image) && !other.broken.has(file)
    )
    .map(([image]) => image)
    .toSorted();

/**
 * @param {z.infer<typeof report>} before - Main's stories
 * @param {z.infer<typeof report>} after - The working tree's stories
 * @returns {{ changed: string[]; added: string[]; removed: string[]; failed: string[]; }} The changed, added, removed and failed stories.
 */
export function compare(before, after) {
  const main = read(before, 'main');
  const here = read(after, 'here');
  return {
    changed: [...here.stories]
      .filter(([, { changed }]) => changed)
      .map(([image]) => image)
      .toSorted(),
    added: only(here, main),
    removed: only(main, here),
    failed: [...main.failed, ...here.failed],
  };
}

/**
 * @param {Omit<ReturnType<typeof compare>, 'failed'>} result - Listed stories
 * @param {(path: string) => boolean} exists - Different sizes have no diff
 * @returns {string} The page as HTML.
 */
export function page({ changed, added, removed }, exists) {
  /**
   * @param {string} title - What happened to the story
   * @param {string} image - Story
   * @param {[string, string][]} files - Captions and images
   * @returns {string} The row as HTML.
   */
  const row = (title, image, files) =>
    `<h2>${title}: ${image}</h2>\n<div>${files
      .filter(([, path]) => exists(path))
      .map(
        ([caption, path]) =>
          `<figure><figcaption>${caption}</figcaption><a href="${path}"><img src="${path}" alt="" loading="lazy"></a></figure>`
      )
      .join('')}</div>`;
  const rows = [
    ...changed.map(image =>
      row('Changed', image, [
        ['Before', `before/${image}.png`],
        ['After', `after/${image}-actual.png`],
        ['Difference', `after/${image}-diff.png`],
      ])
    ),
    ...added.map(image =>
      row('New', image, [['After', `after/${image}-reference.png`]])
    ),
    ...removed.map(image =>
      row('Removed', image, [['Before', `before/${image}.png`]])
    ),
  ];
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Stories compared with main</title>
<style>
body { font: 1rem system-ui; margin: 1.5rem; }
div { display: flex; gap: 1rem; align-items: start; }
figure { flex: 1 1 0; min-width: 0; max-width: 1024px; margin: 0; }
img { max-width: 100%; border: 1px solid #999; }
</style>
<h1>Stories compared with main</h1>
${rows.join('\n') || '<p>No differences.</p>'}
</html>
`;
}

/**
 * Unpack main beside the images. It gets this tree's screenshot config, so
 * only the dashboard differs between the two runs.
 * @param {string} commit - Main's commit
 * @returns {Promise<string>} The folder it was unpacked to.
 */
async function unpack(commit) {
  const tree = join(output, 'main');
  const archive = join(tree, 'main.tar');
  await mkdir(tree, { recursive: true });
  git('archive', '--output', archive, commit);
  execFileSync('tar', ['-xf', archive, '-C', tree], {
    env: { PATH: process.env.PATH },
    timeout: 60000,
  });
  await symlink(resolve('node_modules'), join(tree, 'node_modules'), 'dir');
  for (const file of ['visual.config.mjs', 'visual.setup.mjs']) {
    await cp(join('.storybook', file), join(tree, '.storybook', file));
  }
  return tree;
}

/**
 * @param {string} tree - Checkout to take the screenshots of
 * @param {'all' | 'none'} update - Whether to write or compare main's images
 * @param {string[]} args - Vitest arguments
 * @returns {Promise<{ ok: boolean; data: { testResults: { name: string; status: string; message: string; assertionResults: { fullName: string; status: string; meta: { visual?: { image: string; changed?: boolean | undefined; } | undefined; }; }[]; }[]; }; }>} Whether the run passed, and its report.
 */
async function shoot(tree, update, args) {
  const path = join(output, `${update}.json`);
  const child = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${process.env.VESPIARY_STORYBOOK_HEAP_MB ?? 4096}`,
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config=.storybook/visual.config.mjs',
      `--update=${update}`,
      '--reporter=default',
      '--reporter=json',
      `--outputFile=${path}`,
      ...args,
    ],
    {
      cwd: tree,
      env: {
        ...process.env,
        VESPIARY_VISUAL_OUTPUT: output,
        VESPIARY_VISUAL_NOW: now,
      },
      stdio: 'inherit',
      timeout: 3600000,
    }
  );
  const raw = await readFile(path, 'utf8');
  return { ok: child.status === 0, data: report.parse(JSON.parse(raw)) };
}

/**
 * @param {string} commit - Main's commit
 * @param {string[]} files - Story files, or none for all of them
 * @param {string[]} layouts - Vitest projects
 * @returns {Promise<boolean>} Whether the comparison ran to its end.
 */
async function run(commit, files, layouts) {
  const args = layouts.map(name => `--project=${name}`);
  let before = { ok: true, data: report.parse({ testResults: [] }) };
  try {
    const tree = await unpack(commit);
    const known = files.filter(file => existsSync(join(tree, file)));
    if (known.length || !files.length) {
      before = await shoot(tree, 'all', [...args, ...known]);
    }
  } finally {
    await rm(join(output, 'main'), { recursive: true, force: true });
  }
  const after = await shoot('.', 'none', [...args, ...files]);
  const result = compare(before.data, after.data);
  const html = page(result, path => existsSync(join(output, path)));
  await writeFile(join(output, 'index.html'), html);
  printLine(`\nCompared with main at ${commit.slice(0, 8)}`);
  for (const [title, images] of Object.entries(result)) {
    printLine(`${title}: ${images.length}`);
    for (const image of images) {
      printLine(`  ${image}`);
    }
  }
  printLine(`Images: ${join(output, 'index.html')}`);
  return before.ok && after.ok && !result.failed.length;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: {
        type: 'string',
        multiple: true,
        default: ['storybook-light-small', 'storybook-light-large'],
      },
    },
  });
  const commit = comparisonBase();
  const files = positionals.length ? positionals : select(changes(commit));
  await rm(output, { recursive: true, force: true });
  if (files?.length === 0) {
    printLine('No story is affected');
  } else {
    const ok = await run(commit, files ?? [], values.project);
    process.exitCode = ok ? 0 : 1;
  }
}
