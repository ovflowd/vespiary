import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import { bootstrapFileSchema } from '#config/bootstrap-schema.mjs';
import { PROVIDER_IDS } from '#config/constants.mjs';
import { defaultSettings, SETTINGS_SECTIONS } from '#config/settings.mjs';
import { ROOT, listFiles, readText, readYaml } from '#test/repo.mjs';

const SPEC_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'docs/README.md',
  'docs/getting-started.md',
  'docs/configuration.md',
  'docs/cli.md',
  'docs/api.md',
  'docs/mcp.md',
  'docs/providers.md',
  'docs/messaging.md',
  'docs/cluster.md',
  'docs/deployment/docker.md',
  'docs/deployment/kubernetes.md',
  'docs/deployment/coder.md',
  'docs/deployment/bare-metal.md',
  'docs/security.md',
  'docs/dashboard.md',
  'docs/architecture.md',
  'deploy/helm/vespiary/README.md',
  'deploy/coder/docker/README.md',
  'deploy/coder/vm-azure/README.md',
];

/**
 * Computes GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats numbered.
 *
 * @param {string} markdown - The document
 * @returns {Set<string>} Every anchor a link may point at
 */
const anchorsOf = markdown => {
  /** @type {Set<string>} */
  const anchors = new Set();
  /** @type {Map<string, number>} */
  const seen = new Map();
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
    }
    const match = fenced ? null : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const base = (match[1] ?? '')
      .replaceAll(/<[^>]+>/g, '')
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replaceAll(' ', '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
};

/**
 * Collects Markdown links and images outside code.
 *
 * @param {string} markdown - The document
 * @returns {[string, number][]} Each target with its 1-based line
 */
const linksOf = markdown => {
  /** @type {[string, number][]} */
  const links = [];
  let fenced = false;
  for (const [index, line] of markdown.split('\n').entries()) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      continue;
    }
    const prose = line.replaceAll(/`[^`]*`/g, '');
    for (const match of prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      links.push([match[1] ?? '', index + 1]);
    }
  }
  return links;
};

/**
 * Lists the leaf paths of the default settings; empty objects and arrays are leaves.
 *
 * @param {unknown} value - A settings value
 * @param {string} [prefix] - Dotted path of `value`
 * @returns {string[]} Dotted paths of every leaf
 */
const leafPaths = (value, prefix = '') => {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length === 0
  ) {
    return [prefix];
  }
  return Object.entries(value).flatMap(([key, child]) =>
    leafPaths(child, prefix ? `${prefix}.${key}` : key)
  );
};

/**
 * Unwraps zod wrappers such as `.prefault()` down to the object shape.
 *
 * @param {any} schema - A zod schema
 * @returns {Record<string, any>} The object's shape, empty when there is none
 */
const shapeOf = schema => {
  let current = schema;
  while (current && !current.shape) {
    current = current._zod?.def?.innerType;
  }
  return current?.shape ?? {};
};

describe('documentation', () => {
  it('has every file the spec lists', () => {
    for (const path of SPEC_DOCS) {
      assert.ok(existsSync(join(ROOT, path)), `${path} is missing`);
    }
  });

  it('links only to files and headings that exist', async () => {
    const docs = await listFiles('docs', name => name.endsWith('.md'));
    const deployReadmes = await listFiles(
      'deploy',
      name => name === 'README.md'
    );
    const files = [
      ...docs,
      ...deployReadmes,
      'README.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
    ];
    const problems = [];
    for (const file of files) {
      const text = await readText(file);
      for (const [target, line] of linksOf(text)) {
        if (/^(?:https?:|mailto:)/.test(target)) {
          continue;
        }
        const [path = '', anchor] = target.split('#');
        const resolved = path ? normalize(join(dirname(file), path)) : file;
        if (!existsSync(join(ROOT, resolved))) {
          problems.push(`${file}:${line}: ${target} does not exist`);
          continue;
        }
        if (anchor && resolved.endsWith('.md')) {
          const targetText = await readText(resolved);
          if (!anchorsOf(targetText).has(anchor)) {
            problems.push(
              `${file}:${line}: no heading #${anchor} in ${resolved}`
            );
          }
        }
      }
    }
    assert.deepEqual(problems, []);
  });

  it('is written without em dashes', async () => {
    for (const path of SPEC_DOCS) {
      const text = await readText(path);
      assert.doesNotMatch(text, /\u2014/, `${path} has an em dash`);
    }
  });
});

describe('docs/configuration.md', () => {
  it('documents every setting', async () => {
    const text = await readText('docs/configuration.md');
    const providerIds = new Set(
      /** @type {readonly string[]} */ (PROVIDER_IDS)
    );
    const missing = leafPaths(defaultSettings()).filter(path => {
      if (text.includes(`\`${path}\``)) {
        return false;
      }
      const [section, id, ...rest] = path.split('.');
      return !(
        section === 'providers' &&
        providerIds.has(id ?? '') &&
        text.includes(`\`providers.<id>.${rest.join('.')}\``)
      );
    });
    assert.deepEqual(missing, []);
  });

  it('documents no settings section the daemon does not have', async () => {
    const text = await readText('docs/configuration.md');
    const settings = text.slice(text.indexOf('\n## Settings'));
    const sections = [...settings.matchAll(/^### (\S+)$/gm)].map(
      match => match[1]
    );
    assert.deepEqual(sections, SETTINGS_SECTIONS);
  });

  it('documents every bootstrap variable', async () => {
    const text = await readText('docs/configuration.md');
    const source = await readText('src/config/bootstrap.mjs');
    const names = new Set(source.match(/VESPIARY_[A-Z][A-Z_]*[A-Z]/g));
    const missing = [...names].filter(name => !text.includes(`\`${name}\``));
    assert.deepEqual(missing, []);
  });

  it('shows a bootstrap config and a seed the daemon accepts', async () => {
    const text = await readText('docs/configuration.md');
    const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map(match =>
      parse(match[1] ?? '')
    );
    const full = blocks.find(block => block && 'listen' in block);
    const seed = blocks.find(
      block => block && Object.keys(block).join() === 'seed'
    );
    assert.ok(full && seed, 'the bootstrap and seed examples are missing');
    bootstrapFileSchema.parse(full);
    bootstrapFileSchema.parse(seed);
    const shape = shapeOf(bootstrapFileSchema);
    assert.deepEqual(
      Object.keys(full).toSorted(),
      Object.keys(shape).toSorted()
    );
    for (const key of ['listen', 'store', 'cluster']) {
      assert.deepEqual(
        Object.keys(full[key]).toSorted(),
        Object.keys(shapeOf(shape[key])).toSorted(),
        key
      );
    }
  });
});

describe('deploy/helm/vespiary/README.md', () => {
  it('lists every top-level value', async () => {
    const text = await readText('deploy/helm/vespiary/README.md');
    const values = await readYaml('deploy/helm/vespiary/values.yaml');
    const missing = Object.keys(values).filter(
      key => !new RegExp(`\`${key}[.\`]`).test(text)
    );
    assert.deepEqual(missing, []);
  });
});

describe('docs/messaging.md', () => {
  it('has a Slack manifest whose Messages tab takes direct messages, with only the scopes its events need', async () => {
    const text = await readText('docs/messaging.md');
    const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map(match =>
      parse((match[1] ?? '').replaceAll(/^ {3}/gm, ''))
    );
    const manifest = blocks.find(
      block => block && 'display_information' in block
    );
    assert.ok(manifest, 'the Slack manifest is missing');
    assert.deepEqual(manifest.features.app_home, {
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });
    const scopes = manifest.oauth_config.scopes.bot;
    const events = manifest.settings.event_subscriptions.bot_events;
    assert.ok(events.includes('message.im'));
    const needs = {
      'message.channels': 'channels:history',
      'message.groups': 'groups:history',
      'message.im': 'im:history',
      reaction_added: 'reactions:read',
    };
    for (const event of events) {
      assert.ok(
        scopes.includes(needs[/** @type {keyof typeof needs} */ (event)]),
        event
      );
    }
    assert.equal(
      scopes.includes('app_mentions:read'),
      false,
      'no app_mention event uses app_mentions:read'
    );
  });

  it('says observers and members talk to the orchestrator as information (src/messaging/__tests__/router.test.mjs checks it)', async () => {
    const text = await readText('docs/messaging.md');
    for (const role of ['member', 'observer']) {
      const row =
        text.split('\n').find(line => line.startsWith(`| \`${role}\``)) ?? '';
      assert.match(row, /orchestrator[^|]*information/, role);
    }
  });
});
