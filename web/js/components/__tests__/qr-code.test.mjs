import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { QrCode, qrBeside } from '../qr-code.mjs';

describe('QrCode', () => {
  it('shows the SVG as an image with its alt, never as markup', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const box = /** @type {any} */ (
      QrCode({ svg, alt: 'QR code of the sign-in link' })
    );
    assert.equal(box.type, 'div');
    assert.equal(box.props.class, 'qr');
    assert.equal(box.props.dangerouslySetInnerHTML, undefined);
    const [image] = [box.props.children].flat();
    assert.equal(image.type, 'img');
    assert.equal(image.props.alt, 'QR code of the sign-in link');
    assert.equal(
      image.props.src,
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    );
  });

  it('shows a code only beside the link it holds', () => {
    const drawn = { url: 'https://github.com/login/device', svg: '<svg/>' };
    assert.equal(qrBeside('https://github.com/login/device', drawn), '<svg/>');
    // The same link spelled another way.
    assert.equal(
      qrBeside('https://GitHub.com:443/login/device', drawn),
      '<svg/>'
    );
    // A newer link than the one on screen, between two polls.
    assert.equal(qrBeside('https://github.com/login/device?n=2', drawn), null);
    assert.equal(qrBeside(null, drawn), null);
    assert.equal(qrBeside('https://github.com/login/device', null), null);
    assert.equal(qrBeside('not a link', drawn), null);
  });
});
