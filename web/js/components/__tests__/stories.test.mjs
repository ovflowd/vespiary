import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';

const COMPONENTS = join(import.meta.dirname, '..');

/**
 * Components made for one page or one kind of record, which render that
 * record's API data and are tested with their page. Every other module in
 * `components/` is the shared library: each component it exports needs a
 * story.
 */
const FEATURE_MODULES = [
  'channels/channel-card.mjs',
  'channels/channel-form.mjs',
  'channels/group-picker.mjs',
  'channels/pairing-panel.mjs',
  'forms/account-form.mjs',
  'forms/enqueue-form.mjs',
  'forms/identities-field.mjs',
  'forms/person-form.mjs',
  'forms/project-form.mjs',
  'job-actions.mjs',
  'layout.mjs',
  'node-card.mjs',
  'people.mjs',
  'people/dialogs.mjs',
  'people/invites.mjs',
  'people/names.mjs',
  'people/passkeys.mjs',
  'providers.mjs',
  'schema-fields.mjs',
  'schema-form.mjs',
];

/**
 * The component modules below `components/`, tests and stories excluded.
 *
 * @returns {Promise<string[]>} Paths relative to `components/`, with `/`
 */
const modules = async () => {
  const entries = await readdir(COMPONENTS, {
    recursive: true,
    withFileTypes: true,
  });

  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .map(entry =>
      relative(COMPONENTS, join(entry.parentPath, entry.name))
        .split(sep)
        .join('/')
    )
    .filter(path => !path.split('/').includes('__tests__'))
    .toSorted();
};

/**
 * The components a module exports: its PascalCase constants and functions.
 *
 * @param {string} text - The module's source
 * @returns {string[]} The component names
 */
const exportedComponents = text =>
  [
    ...text.matchAll(
      /^export (?:const ([A-Z][a-z]\w*)\s*=|function ([A-Z][a-z]\w*)\s*\()/gm
    ),
  ].map(match => /** @type {string} */ (match[1] ?? match[2]));

/**
 * What the stories cover: each story file's component and subcomponents.
 *
 * @returns {Promise<Map<string, string>>} Component name to story file
 */
const storied = async () => {
  const names = await readdir(import.meta.dirname);
  const files = names.filter(name => name.endsWith('.stories.mjs'));
  /** @type {Map<string, string>} */
  const covered = new Map();

  for (const file of files) {
    const text = await readFile(join(import.meta.dirname, file), 'utf8');
    const component = /^\s+component: (\w+),$/m.exec(text)?.[1];
    assert.ok(component, `${file} names no component in its meta`);
    assert.match(text, /^\s+title: '[A-Z]\w+\/\w+',$/m, `${file}: title`);
    assert.match(text, /^export const [A-Z]\w* = /m, `${file}: no story`);
    covered.set(component, file);
    const subcomponents = /^\s+subcomponents: \{([^}]*)\},$/m.exec(text);
    for (const name of subcomponents?.[1]?.split(',') ?? []) {
      const [key] = name.trim().split(':', 1);
      if (key) {
        covered.set(key, file);
      }
    }
  }

  return covered;
};

describe('component stories', () => {
  it('finds PascalCase function exports as well as constants', () => {
    assert.deepEqual(
      exportedComponents(
        'export function First() {}\nexport const Second = () => null;\nexport function helper() {}'
      ),
      ['First', 'Second']
    );
  });

  it('lists only feature modules that exist', async () => {
    const paths = await modules();
    const present = new Set(paths);
    for (const path of FEATURE_MODULES) {
      assert.ok(present.has(path), `${path} is gone`);
    }
  });

  it('every shared component has a story, as its component or a subcomponent', async () => {
    const covered = await storied();
    /** @type {string[]} */
    const missing = [];
    let shared = 0;

    const paths = await modules();
    for (const path of paths) {
      if (FEATURE_MODULES.includes(path)) {
        continue;
      }

      const text = await readFile(join(COMPONENTS, path), 'utf8');
      for (const name of exportedComponents(text)) {
        shared += 1;
        if (!covered.has(name)) {
          missing.push(`${name} (components/${path})`);
        }
      }
    }

    assert.ok(shared >= 40, `found only ${shared} shared components`);
    assert.deepEqual(
      missing,
      [],
      'add a story in components/__tests__/<name>.stories.mjs, or name it in the subcomponents of a related one'
    );
  });
});
