import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import {
  formatPhone,
  identityName,
  identityText,
  loadPhoneNumbers,
} from '../identities.mjs';

before(loadPhoneNumbers);

describe('formatPhone', () => {
  it('writes stored digits for dialling from abroad', () => {
    assert.equal(formatPhone('4915112345678'), '+49 1511 2345678');
    assert.equal(formatPhone('5562996636283'), '+55 62 99663 6283');
    assert.equal(formatPhone('14155552671'), '+1 415 555 2671');
  });

  it('adds the 9 an old Brazilian mobile id lacks', () => {
    assert.equal(formatPhone('556296636283'), '+55 62 99663 6283');
    assert.equal(formatPhone('551133334444'), '+55 11 3333 4444');
  });

  it('drops the old 1 of a Mexican mobile id', () => {
    assert.equal(formatPhone('5215512345678'), '+52 55 1234 5678');
    assert.equal(formatPhone('525512345678'), '+52 55 1234 5678');
  });

  it('puts only a + before digits of no country', () => {
    assert.equal(formatPhone('999123'), '+999123');
  });
});

describe('identityText', () => {
  it('formats a WhatsApp number, stored as digits or as typed before', () => {
    assert.deepEqual(identityText('whatsapp', '4915112345678'), {
      kind: 'phone',
      text: '+49 1511 2345678',
    });
    assert.deepEqual(identityText('whatsapp', '+49 151 12345678'), {
      kind: 'phone',
      text: '+49 1511 2345678',
    });
  });

  it('keeps a WhatsApp id that is no number as it is', () => {
    assert.deepEqual(identityText('whatsapp', '1234@lid'), {
      kind: 'id',
      text: '1234@lid',
    });
  });

  it('marks numeric and Slack user ids as ids', () => {
    for (const [platform, id] of [
      ['telegram', '123456789'],
      ['telegram', '-1001234'],
      ['discord', '80351110224678912'],
      ['slack', 'U0123ABCD'],
      ['slack', 'W0123ABCD'],
    ]) {
      assert.deepEqual(identityText(platform, id), { kind: 'id', text: id });
    }
  });

  it('puts one @ before a username', () => {
    assert.deepEqual(identityText('telegram', 'casey'), {
      kind: 'handle',
      text: '@casey',
    });
    assert.deepEqual(identityText('discord', '@casey.dev'), {
      kind: 'handle',
      text: '@casey.dev',
    });
  });

  it('keeps an id of a platform it does not know as it is', () => {
    assert.deepEqual(identityText('matrix', '@casey:example.org'), {
      kind: 'id',
      text: '@casey:example.org',
    });
  });
});

describe('identityName', () => {
  it('names the platform, and says an id is one', () => {
    assert.equal(
      identityName('whatsapp', '4915112345678'),
      'WhatsApp +49 1511 2345678'
    );
    assert.equal(identityName('telegram', '123'), 'Telegram ID 123');
    assert.equal(identityName('discord', 'casey'), 'Discord @casey');
  });
});
