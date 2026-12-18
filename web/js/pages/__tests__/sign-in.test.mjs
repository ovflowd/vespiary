import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CopyValue } from '../../components/buttons.mjs';
import {
  DeviceCode,
  QrCode,
  SIGN_IN_QR_ALT,
} from '../../components/qr-code.mjs';
import {
  isGone,
  LoginProgress,
  LoginSteps,
  isRunningConflict,
} from '../accounts/sign-in.mjs';

/**
 * Every text child and the `href`s of a rendered tree, in order, with the
 * copyable values rendered.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(texts);
  }

  if (typeof node !== 'object') {
    const text = String(node).trim();

    return text ? [text] : [];
  }

  // A copyable value shows its value as text and hands it to its button.
  if (node.type === CopyValue) {
    return texts(CopyValue(node.props));
  }

  if (node.type === DeviceCode) {
    return texts(DeviceCode(node.props));
  }

  const own = [node.props?.href, node.props?.text].filter(Boolean);

  return [...own, ...[node.props?.children].flat().flatMap(texts)];
};

/**
 * Component types in a rendered tree, by name.
 *
 * @param {any} node - A node
 * @returns {string[]} The names
 */
const components = node => {
  if (!node || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(components);
  }

  const name = typeof node.type === 'function' ? [node.type.name] : [];

  return [...name, ...[node.props?.children].flat().flatMap(components)];
};

/**
 * The nodes of a rendered tree that one component made.
 *
 * @param {any} node - A node
 * @param {Function} type - The component
 * @returns {any[]} Its nodes, in order
 */
const nodesOf = (node, type) => {
  if (!node || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(child => nodesOf(child, type));
  }

  const own = node.type === type ? [node] : [];

  return [
    ...own,
    ...[node.props?.children].flat().flatMap(child => nodesOf(child, type)),
  ];
};

const URL = 'https://auth.openai.com/codex/device';

/** Takes a sign-in's next state; these renders never call it. */
const update = () => {};

describe('sign-in dialog', () => {
  it('shows the link and the device code with copy buttons', () => {
    const shown = texts(
      LoginSteps({ session: { url: URL, userCode: 'ABCD-12345' } })
    );
    assert.ok(shown.includes('ABCD-12345'));
    assert.equal(shown.filter(text => text === URL).length, 3);
  });

  it('adds the QR code of the link once there is one, keeping the link as text', () => {
    const steps = LoginSteps({
      session: { url: URL, userCode: 'ABCD-12345' },
      qr: '<svg></svg>',
    });
    const shown = texts(steps);
    assert.equal(shown.filter(text => text === URL).length, 3);
    assert.ok(shown.includes('ABCD-12345'));
    assert.ok(shown.some(text => /scan its QR code/.test(text)));
    const [qr] = nodesOf(steps, QrCode);
    assert.deepEqual(qr?.props, { svg: '<svg></svg>', alt: SIGN_IN_QR_ALT });

    const without = LoginSteps({ session: { url: URL, userCode: null } });
    assert.deepEqual(nodesOf(without, QrCode), []);
    assert.ok(!texts(without).some(text => /QR/.test(text)));
  });

  it('asks for the pasted code only while the sign-in waits for it', () => {
    const waiting = LoginProgress({
      session: { state: 'waiting_for_code', url: URL, userCode: null },
      update,
    });
    assert.ok(components(waiting).includes('PasteCode'));
    assert.ok(components(waiting).includes('SessionSteps'));

    const done = LoginProgress({
      session: { state: 'done', url: null, detail: 'logged in' },
      update,
    });
    assert.deepEqual(components(done), ['Badge']);
    assert.ok(texts(done).includes('logged in'));
    assert.ok(texts(done).includes('Signed in.'));
  });

  it('shows a device link before its code is read', () => {
    const waiting = LoginProgress({
      session: { state: 'waiting_for_user', url: URL, userCode: null },
      update,
    });
    assert.ok(components(waiting).includes('SessionSteps'));
    assert.ok(!components(waiting).includes('PasteCode'));
  });

  it('stops polling only on a sign-in the node no longer knows', () => {
    assert.equal(isGone({ status: 404 }), true);
    assert.equal(isGone({ status: 401 }), true);
    assert.equal(isGone({ status: 500 }), false);
    assert.equal(isGone({ status: 0 }), false);
    assert.equal(isGone(null), false);
  });

  it("offers to stop only the account's own running sign-in", () => {
    const own = {
      status: 409,
      message: 'a sign-in for acc_1 is already running: cancel it',
    };
    assert.equal(isRunningConflict(own), true);
    const limit = {
      status: 409,
      message: 'too many sign-ins are running on this node',
    };
    assert.equal(isRunningConflict(limit), false);
    assert.equal(isRunningConflict(null), false);
  });
});
