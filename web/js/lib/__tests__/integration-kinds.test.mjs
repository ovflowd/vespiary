import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { integrationKinds } from '#integrations/catalog.mjs';
import { INTEGRATION_STATUSES as SERVER_STATUSES } from '#integrations/constants.mjs';

import { ICON_NAMES } from '../../components/icons.mjs';
import { SIMPLE_ICONS } from '../../vendor/simple-icons/icons.mjs';
import {
  byName,
  connectedStatus,
  INTEGRATION_KINDS,
  INTEGRATION_STATUSES,
  integrationStatus,
  kindInfo,
  LOCAL_KINDS,
} from '../integration-kinds.mjs';

const VENDORED = join(import.meta.dirname, '../../vendor/simple-icons');

describe('integration kinds', () => {
  it('has every kind the server offers, in its group, label and order', () => {
    assert.deepEqual(
      Object.entries(INTEGRATION_KINDS).map(([kind, info]) => [
        kind,
        info.group,
        info.label,
      ]),
      integrationKinds().map(kind => [kind.kind, kind.group, kind.label])
    );
  });

  it('gives each kind a line, a tag and exactly one icon that exists', () => {
    const kinds = { ...INTEGRATION_KINDS, ...LOCAL_KINDS };

    for (const [kind, info] of Object.entries(kinds)) {
      assert.ok(info.description, `${kind}: description`);
      assert.ok(info.tag, `${kind}: tag`);
      assert.ok(Boolean(info.brand) !== Boolean(info.icon), `${kind}: icon`);
      if (info.brand) {
        assert.ok(SIMPLE_ICONS[info.brand], `${kind}: ${info.brand} vendored`);
      } else {
        assert.ok(
          ICON_NAMES.includes(info.icon ?? ''),
          `${kind}: ${info.icon}`
        );
      }
    }
  });

  it('gives no two kinds the same icon, and none a sidebar page’s', async () => {
    const icons = [
      ...Object.values(INTEGRATION_KINDS),
      ...Object.values(LOCAL_KINDS),
    ].map(info => info.brand ?? info.icon ?? '');
    const navigation = await readFile(
      join(import.meta.dirname, '../../components/navigation.mjs'),
      'utf8'
    );
    const pages = new Set(
      [...navigation.matchAll(/icon: '([\w-]+)'/g)].map(match => match[1])
    );

    assert.deepEqual(icons, [...new Set(icons)]);
    assert.ok(pages.has('nodes') && pages.has('projects'));
    assert.deepEqual(
      icons.filter(icon => pages.has(icon)),
      []
    );
  });

  it('vendors exactly the brand marks the kinds use', () => {
    const used = Object.values(INTEGRATION_KINDS).flatMap(info =>
      info.brand ? [info.brand] : []
    );

    assert.deepEqual(Object.keys(SIMPLE_ICONS).toSorted(), used.toSorted());
  });

  it('shows a kind a newer server added with its group’s tag and icon', () => {
    assert.deepEqual(kindInfo('matrix', 'chat'), {
      group: 'chat',
      label: 'matrix',
      description: '',
      tag: 'Chat',
      icon: 'messaging',
    });
    assert.equal(kindInfo('thing').icon, 'integrations');
  });

  it('shows a project’s local folder, which is no integration', () => {
    assert.equal(kindInfo('path').icon, 'folder-open');
    assert.ok(!Object.hasOwn(INTEGRATION_KINDS, 'path'));
  });
});

describe('integration statuses', () => {
  it('words every status the server reports', () => {
    assert.deepEqual(Object.keys(INTEGRATION_STATUSES), [...SERVER_STATUSES]);
    assert.deepEqual(integrationStatus('ok'), {
      label: 'Connected',
      tone: 'ok',
      icon: 'check',
    });
    assert.deepEqual(integrationStatus('new'), {
      label: 'new',
      tone: 'neutral',
    });
  });

  it('shows a step left to do apart from an error, never by colour alone', () => {
    const pairing = integrationStatus('needs_pairing');
    const setup = integrationStatus('needs_setup');
    const error = integrationStatus('failing');
    assert.equal(pairing.label, 'Needs pairing');
    assert.equal(setup.label, 'Needs setup');
    assert.equal(error.label, 'Error');
    assert.notEqual(pairing.tone, error.tone);
    assert.notEqual(setup.tone, error.tone);
    for (const badge of Object.values(INTEGRATION_STATUSES)) {
      assert.ok(badge.icon && ICON_NAMES.includes(badge.icon), badge.label);
    }
    const icons = Object.values(INTEGRATION_STATUSES).map(badge => badge.icon);
    assert.equal(new Set(icons).size, icons.length, 'one icon per status');
  });

  it('orders by name, whatever the status, so no card jumps', () => {
    const items = [
      { id: 'chat:b', name: 'team', status: 'ok' },
      { id: 'chat:a', name: 'Team', status: 'failing' },
      { id: 'chat:c', name: 'box 10', status: 'needs_pairing' },
      { id: 'chat:d', name: 'box 9', status: 'disabled' },
      { id: 'chat:e', name: 'alerts', status: 'needs_setup' },
    ];
    assert.deepEqual(
      byName(items).map(item => item.id),
      ['chat:e', 'chat:d', 'chat:c', 'chat:a', 'chat:b']
    );
    assert.equal(items[0]?.id, 'chat:b', 'the list given stays as it was');
  });

  it('counts the connected integrations of a kind', () => {
    assert.deepEqual(connectedStatus(0), {
      label: 'Not connected',
      tone: 'neutral',
    });
    assert.deepEqual(connectedStatus(2), { label: '2 connected', tone: 'ok' });
  });
});

describe('the vendored Simple Icons', () => {
  it('match the SHA-256 sums scripts/vendor-simple-icons.mjs recorded', async () => {
    const text = await readFile(join(VENDORED, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);

    assert.equal(manifest.package, 'simple-icons');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.license, 'CC0-1.0');
    assert.match(manifest.integrity, /^sha512-/);
    assert.deepEqual(Object.keys(manifest.sha256).toSorted(), [
      'DISCLAIMER',
      'LICENSE',
      'icons.mjs',
    ]);
    assert.deepEqual(Object.keys(manifest.icons), Object.keys(SIMPLE_ICONS));
    for (const [slug, icon] of Object.entries(manifest.icons)) {
      assert.equal(icon.title, SIMPLE_ICONS[slug]?.title, slug);
      assert.match(icon.source, /^https:\/\//, slug);
    }

    for (const [name, sum] of Object.entries(manifest.sha256)) {
      const bytes = await readFile(join(VENDORED, name));

      assert.equal(hash('sha256', bytes), sum, name);
    }
  });

  it('are single paths on the 24 by 24 grid', () => {
    for (const [slug, icon] of Object.entries(SIMPLE_ICONS)) {
      assert.ok(icon.title, slug);
      assert.match(icon.path, /^[MmZzLlHhVvCcSsQqTtAa\d\s.,-]+$/, slug);
    }
  });
});
