import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AGENT_NAMES } from '#cli/installers.mjs';

import { INSTALLABLE_AGENTS } from '../lib/constants.mjs';
import { actorLabel, numberInput } from '../lib/format.mjs';
import { withJobs } from '../lib/node-stats.mjs';
import { passkeySupportProblem } from '../lib/session.mjs';
import { humanize, mebibytes } from '../lib/settings-labels.mjs';

/**
 * A fake `window` for the passkey support checks.
 *
 * @param
 * {{ secure?: boolean, hostname?: string, port?: string, protocol?: string, webauthn?: boolean }}
 * options - Secure context, location parts, and whether WebAuthn exists
 * @returns {any} The fake window
 */
const scope = ({
  secure = true,
  hostname = 'localhost',
  port = '',
  protocol = 'http:',
  webauthn = true,
}) => ({
  isSecureContext: secure,
  location: { hostname, port, protocol },
  PublicKeyCredential: webauthn ? class {} : undefined,
});

describe('numeric form fields', () => {
  it('a typed 0 stays 0 instead of falling back', () => {
    assert.equal(numberInput('0', 3), 0);
    assert.equal(numberInput(' 12 ', 3), 12);
  });

  it('only a blank field takes the fallback', () => {
    assert.equal(numberInput('', 3), 3);
    assert.equal(numberInput('  ', 3), 3);
  });

  it("an invalid value reaches the server's validation unchanged", () => {
    assert.equal(numberInput('1.5', 3), 1.5);
    assert.equal(numberInput('-1', 3), -1);
  });
});

describe('passkey support notice', () => {
  it('the tunnel hint uses the port the dashboard is served on', () => {
    const problem = passkeySupportProblem(
      scope({ secure: false, hostname: 'myhost', port: '8080' })
    );
    assert.match(problem ?? '', /http:\/\/localhost:8080\)/);
    assert.doesNotMatch(problem ?? '', /7700/);
  });

  it('without a port in the URL the hint has none either', () => {
    const problem = passkeySupportProblem(
      scope({ secure: false, hostname: 'myhost' })
    );
    assert.match(problem ?? '', /http:\/\/localhost\)/);
  });

  it('an IP address and a browser without WebAuthn are explained, a secure host name is fine', () => {
    assert.match(
      passkeySupportProblem(scope({ hostname: '127.0.0.1', port: '7701' })) ??
        '',
      /localhost:7701 instead/
    );
    assert.match(
      passkeySupportProblem(scope({ webauthn: false })) ?? '',
      /does not support passkeys/
    );
    assert.equal(passkeySupportProblem(scope({})), null);
  });
});

describe('nodes', () => {
  it("each node gets the jobs it holds, and none of another node's", () => {
    const nodes = withJobs(
      [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }],
      [
        { id: 'j1', leaseNode: 'n1' },
        { id: 'j2', leaseNode: 'n2' },
        { id: 'j3', leaseNode: 'n1' },
        { id: 'j4', leaseNode: null },
      ]
    );
    assert.deepEqual(
      nodes.map(node => [node.id, node.jobs.map(job => job.id)]),
      [
        ['n1', ['j1', 'j3']],
        ['n2', ['j2']],
        ['n3', []],
      ]
    );
  });
});

describe('labels', () => {
  it('settings keys read as words', () => {
    assert.equal(humanize('apiKey'), 'API Key');
    assert.equal(humanize('openai'), 'OpenAI');
    assert.equal(humanize('opencode'), 'OpenCode');
    assert.equal(humanize('diskPressurePct'), 'Disk Pressure (%)');
    assert.equal(humanize('pingSec'), 'Ping (s)');
    assert.equal(humanize('callTimeoutSec'), 'Call Timeout (s)');
    assert.equal(humanize('graceSec'), 'Grace (s)');
    assert.equal(humanize('silenceSec'), 'Silence (s)');
    assert.equal(humanize('retryMinSec'), 'First Retry Wait (s)');
    assert.equal(humanize('retryMaxSec'), 'Longest Retry Wait (s)');
    assert.equal(humanize('instance'), 'Instance');
  });

  it('byte counts are shown and entered in MiB', () => {
    assert.equal(mebibytes.show(15_728_640), '15');
    assert.equal(mebibytes.parse('15'), 15_728_640);
    assert.equal(mebibytes.parse(mebibytes.show(1_500_000)), 1_499_464);
    assert.equal(mebibytes.show(null), '');
  });

  it('the signed-in passkey shows by its label', () => {
    assert.equal(actorLabel('passkey:Linux PC'), 'Linux PC');
    assert.equal(actorLabel('token:ci'), 'token:ci');
    assert.equal(actorLabel(undefined), '');
  });

  it('the install hint offers exactly the agents the installer knows', () => {
    assert.deepEqual(INSTALLABLE_AGENTS, AGENT_NAMES);
  });
});
