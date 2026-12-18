import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import {
  activeFingerprints,
  KEYS_FILE,
  keysFile,
} from '../vendor-node-release-keys.mjs';

const A = '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356';
const B = 'DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7';
const RETIRED = 'C0D6248439F1D5604AAFFB4021D900FFDB233756';

/** A README shaped like nodejs/release-keys'. */
const README = `# Node.js Release Keys

<!-- Active releasers keys -->

* **One** [\`${A}\`](./keys/${A}.asc)
* **Two** [\`${B}\`](./keys/${B}.asc)

<!-- /Active releasers keys -->

<!-- Retired keys -->

* **Old** [\`${RETIRED}\`](./keys/${RETIRED}.asc)

<!-- /Retired keys -->
`;

describe('vendoring the Node.js release keys', () => {
  it('takes only the active releasers’ keys', () => {
    assert.deepEqual(activeFingerprints(README), [A, B]);
    assert.throws(() => activeFingerprints('# nothing'), /no active/);
    assert.throws(
      () =>
        activeFingerprints(
          '<!-- Active releasers keys -->\n<!-- /Active releasers keys -->'
        ),
      /lists no active releaser/
    );
  });

  it('names the commit and every key above the keys', () => {
    const text = keysFile({
      commit: 'abc',
      keys: [
        { fingerprint: A, armor: 'armor one\n' },
        { fingerprint: B, armor: 'armor two' },
      ],
    });

    assert.match(text, /release-keys at abc\./);
    assert.ok(text.indexOf(B) < text.indexOf('armor one'));
    assert.ok(text.endsWith('armor two\n'));
  });

  it('vendored the keys its header lists', async () => {
    const text = await readFile(KEYS_FILE, 'utf8');
    const header = text.slice(0, text.indexOf('-----BEGIN'));
    const listed = header.match(/^[0-9A-F]{40}$/gm) ?? [];

    assert.match(header, /release-keys at [0-9a-f]{40}\./);
    assert.ok(listed.length > 0);
    assert.equal(
      (text.match(/-----BEGIN PGP PUBLIC KEY BLOCK-----/g) ?? []).length,
      listed.length
    );
  });
});
