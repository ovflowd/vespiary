import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toString as qrToString } from 'qrcode';

import { hasErrorCode } from '../errors.mjs';
import { isVendorUrl } from '../net.mjs';
import { drawQr, signInQr, signInQrQuery } from '../qr.mjs';

const HOSTS = ['auth.openai.com'];
const LINK = 'https://auth.openai.com/codex/device';

describe('sign-in QR codes', () => {
  it('draws the link as SVG or as text for a terminal', async () => {
    const svg = await signInQr({ url: LINK, hosts: HOSTS }, 'svg');
    const expected = await qrToString(LINK, { type: 'svg', margin: 2 });
    assert.deepEqual(svg, { url: LINK, svg: expected });
    assert.match(expected, /^<svg /);

    const terminal = await signInQr({ url: LINK, hosts: HOSTS }, 'terminal');
    const text = await drawQr(LINK, 'terminal');
    assert.deepEqual(terminal, { url: LINK, terminal: text });
    assert.match(text, /▄/);
  });

  it('draws only https links on the vendor hosts, and names none of the others', async () => {
    const refused = [
      'http://auth.openai.com/codex/device',
      'https://auth.openai.com.evil.example/codex/device',
      'https://evil.example/codex/device',
      'https://user:pass@auth.openai.com/codex/device',
      'javascript:alert(1)',
      'data:text/html,hi',
      'not a link',
    ];

    for (const link of refused) {
      await assert.rejects(
        signInQr({ url: link, hosts: HOSTS }, 'svg'),
        error =>
          hasErrorCode(error, 'E_CONFLICT') &&
          !(/** @type {Error} */ (error).message.includes(link)),
        link
      );
    }

    const sub = await signInQr(
      { url: 'https://eu.auth.openai.com/device', hosts: HOSTS },
      'svg'
    );
    assert.equal(sub.url, 'https://eu.auth.openai.com/device');
  });

  it('draws an exact host only on itself and its own port', async () => {
    const hosts = ['git.example.com:8443'];
    const own = await signInQr(
      { url: 'https://git.example.com:8443/login/device', hosts, exact: true },
      'svg'
    );
    assert.equal(own.url, 'https://git.example.com:8443/login/device');

    const refused = [
      'https://git.example.com/login/device',
      'https://git.example.com:9999/login/device',
      'https://x.git.example.com:8443/login/device',
      'http://git.example.com:8443/login/device',
    ];

    for (const link of refused) {
      await assert.rejects(
        signInQr({ url: link, hosts, exact: true }, 'svg'),
        error => hasErrorCode(error, 'E_CONFLICT'),
        link
      );
    }

    const plain = await signInQr(
      {
        url: 'https://github.com:443/login/device',
        hosts: ['github.com'],
        exact: true,
      },
      'svg'
    );
    assert.equal(plain.url, 'https://github.com/login/device');
  });

  it('answers a conflict, not a crash, for a link no QR code can hold', async () => {
    const link = `${LINK}?state=${'a'.repeat(4000)}`;
    await assert.rejects(
      signInQr({ url: link, hosts: HOSTS }, 'svg'),
      error =>
        hasErrorCode(error, 'E_CONFLICT') &&
        /too long for a QR code/.test(/** @type {Error} */ (error).message) &&
        !(/** @type {Error} */ (error).message.includes('aaaa'))
    );
  });

  it('takes svg unless a terminal asks, and nothing else', () => {
    assert.deepEqual(signInQrQuery.parse({}), { format: 'svg' });
    assert.deepEqual(signInQrQuery.parse({ format: 'terminal' }), {
      format: 'terminal',
    });
    assert.equal(signInQrQuery.safeParse({ format: 'raw' }).success, false);
    assert.equal(signInQrQuery.safeParse({ size: '9' }).success, false);
  });

  it('matches hosts by name, never by a prefix or a suffix without a dot', () => {
    const cases = {
      'https://claude.ai/x': true,
      'https://a.claude.ai/x': true,
      'https://notclaude.ai/x': false,
      'https://claude.ai.x/x': false,
    };

    for (const [link, allowed] of Object.entries(cases)) {
      assert.equal(isVendorUrl(new URL(link), ['claude.ai']), allowed, link);
      assert.equal(
        isVendorUrl(new URL(link), ['claude.ai'], { exact: true }),
        link === 'https://claude.ai/x',
        `${link} exact`
      );
    }
  });
});
