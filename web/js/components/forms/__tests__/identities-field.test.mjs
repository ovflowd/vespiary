import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/people' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { ChipsField } = await import('../../fields.mjs');
const { IdentitiesField, identityPlatforms } =
  await import('../identities-field.mjs');
const { loadPhoneNumbers } = await import('../../../lib/identities.mjs');

await loadPhoneNumbers();

/**
 * Calls every function component down to elements, except the chips fields,
 * which keep state and are read by their props.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any} The node with its function components called
 */
const expand = node => {
  if (node === null || typeof node !== 'object') {
    return node;
  }

  if (Array.isArray(node)) {
    return node.map(expand);
  }

  if (typeof node.type === 'function' && node.type !== ChipsField) {
    return expand(node.type(node.props));
  }

  return {
    ...node,
    props: { ...node.props, children: expand(node.props?.children) },
  };
};

/**
 * Every node of a tree, depth first.
 *
 * @param {any} node - An expanded node
 * @returns {any[]} The nodes
 */
const nodes = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(nodes);
  }

  return [node, ...nodes(node.props?.children)];
};

/**
 * The text of a tree, pieces joined by spaces.
 *
 * @param {any} node - An expanded node
 * @returns {string} The text
 */
const text = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }

  if (typeof node !== 'object') {
    return String(node);
  }

  return [Array.isArray(node) ? node : node.props?.children]
    .flat()
    .map(text)
    .join(' ');
};

/**
 * Renders the field and picks out its chips fields and its text.
 *
 * @param {Record<string, any>} props - What differs from the defaults
 * @returns {{ fields: any[], text: string, links: any[] }} The parts
 */
const render = props => {
  const tree = expand(
    IdentitiesField({
      identities: {},
      saved: {},
      configured: null,
      onChange: () => {},
      ...props,
    })
  );
  const all = nodes(tree);

  return {
    fields: all.filter(node => node.type === ChipsField),
    text: text(tree).replaceAll(/\s+/g, ' '),
    links: all.filter(node => node.type === 'a'),
  };
};

describe('identityPlatforms', () => {
  it('offers every platform while the channels are unknown', () => {
    const platforms = identityPlatforms(null, {}, {});
    assert.deepEqual(
      platforms.map(platform => platform.id),
      ['whatsapp', 'telegram', 'discord', 'slack']
    );
    assert.ok(platforms.every(platform => platform.configured));
  });

  it('offers only platforms with a channel, then held ones without', () => {
    assert.deepEqual(
      identityPlatforms(
        ['slack', 'telegram'],
        { whatsapp: ['4915112345678'], discord: [] },
        { whatsapp: ['4915112345678'], discord: [] }
      ),
      [
        { id: 'telegram', label: 'Telegram', configured: true },
        { id: 'slack', label: 'Slack', configured: true },
        { id: 'whatsapp', label: 'WhatsApp', configured: false },
      ]
    );
    assert.deepEqual(identityPlatforms([], {}, {}), []);
  });

  it('keeps a platform whose id is only in the edit, typed while the channels loaded', () => {
    assert.deepEqual(
      identityPlatforms(['telegram'], {}, { whatsapp: ['4915100000009'] }),
      [
        { id: 'telegram', label: 'Telegram', configured: true },
        { id: 'whatsapp', label: 'WhatsApp', configured: false },
      ]
    );
  });
});

describe('IdentitiesField', () => {
  it('sends to the chat setup instead of showing empty fields', () => {
    const { fields, text: shown, links } = render({ configured: [] });
    assert.equal(fields.length, 0);
    assert.match(shown, /No chat channel is set up yet/);
    assert.doesNotMatch(shown, /\/link CODE/);
    assert.deepEqual(
      links.map(link => link.props.href),
      ['#/integrations/chat']
    );
  });

  it('sends to the given chat setup, such as the wizard step', () => {
    const { links } = render({
      configured: [],
      chatSetup: '/setup/messaging',
    });
    assert.deepEqual(
      links.map(link => link.props.href),
      ['#/setup/messaging']
    );
  });

  it('asks for ids on the platforms with a channel, with the link hint', () => {
    const {
      fields,
      text: shown,
      links,
    } = render({
      configured: ['telegram'],
      identities: { telegram: ['123'] },
      saved: { telegram: ['123'] },
    });
    assert.deepEqual(
      fields.map(field => [field.props.label, field.props.values]),
      [['Telegram', ['123']]]
    );
    assert.equal(fields[0].props.canAdd, true);
    assert.equal(fields[0].props.hint, undefined);
    assert.match(shown, /\/link CODE/);
    assert.equal(links.length, 0);
  });

  it('formats each platform’s ids, names them, and reads typed ones', () => {
    const { fields } = render({
      configured: ['whatsapp', 'telegram'],
      identities: { whatsapp: ['4915112345678'] },
    });
    const [whatsapp, telegram] = fields;
    assert.equal(whatsapp.props.placeholder, '+49 1511 2345678');
    assert.equal(telegram.props.placeholder, '123456789');
    assert.equal(
      whatsapp.props.name('4915112345678'),
      'WhatsApp +49 1511 2345678'
    );
    assert.equal(telegram.props.name('123'), 'Telegram ID 123');
    assert.deepEqual(whatsapp.props.parse('+49 1511 2345678'), {
      value: '4915112345678',
      note: 'Adds +49 1511 2345678.',
    });
    assert.deepEqual(whatsapp.props.display('4915112345678').props, {
      platform: 'whatsapp',
      id: '4915112345678',
    });
    assert.equal(whatsapp.props.icon.props.platform, 'whatsapp');
  });

  it('keeps a saved identity without a channel, marked and only removable', () => {
    /** @type {Record<string, string[]>[]} */
    const changes = [];
    const { fields, text: shown } = render({
      configured: [],
      identities: { discord: ['80351110224678912'] },
      saved: { discord: ['80351110224678912'] },
      onChange: (/** @type {Record<string, string[]>} */ next) =>
        changes.push(next),
    });
    assert.match(shown, /No chat channel is set up yet/);
    assert.deepEqual(
      fields.map(field => field.props.label),
      ['Discord (no channel)']
    );
    assert.equal(fields[0].props.canAdd, false);
    assert.match(fields[0].props.hint, /No Discord channel is set up/);
    fields[0].props.onChange([]);
    assert.deepEqual(changes, [{ discord: [] }]);
  });

  it('shows an id typed while the channels loaded once its platform has none', () => {
    const { fields } = render({
      configured: ['telegram'],
      identities: { whatsapp: ['4915100000009'] },
    });
    assert.deepEqual(
      fields.map(field => [field.props.label, field.props.values]),
      [
        ['Telegram', []],
        ['WhatsApp (no channel)', ['4915100000009']],
      ]
    );
    assert.deepEqual(
      fields.map(field => field.key),
      ['telegram', 'whatsapp'],
      'keyed by platform, so a half-typed id stays with its field'
    );
  });

  it('keeps that field while the last id is removed and not yet saved', () => {
    const { fields } = render({
      configured: ['slack'],
      identities: { whatsapp: [] },
      saved: { whatsapp: ['4915112345678'] },
    });
    assert.deepEqual(
      fields.map(field => [field.props.label, field.props.values]),
      [
        ['Slack', []],
        ['WhatsApp (no channel)', []],
      ]
    );
    assert.equal(
      fields[1].props.hint,
      'Saving removes their WhatsApp ids. Cancel keeps them.'
    );
  });

  it('drops the field of an unsaved id without a channel once it is removed', () => {
    const { fields } = render({
      configured: ['slack'],
      identities: { whatsapp: [] },
    });
    assert.deepEqual(
      fields.map(field => field.props.label),
      ['Slack']
    );
  });
});
