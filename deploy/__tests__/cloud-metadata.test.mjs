import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import {
  renderAgentUnits,
  renderReviewUnits,
  renderUnit,
} from '#cli/systemd.mjs';
import {
  METADATA_ADDRESSES,
  METADATA_DENY,
  UNIT_METADATA_DENY,
} from '#core/constants.mjs';
import { planRunnerInstall } from '#runners/claude/install.mjs';
import { planCodexInstall } from '#runners/codex/install.mjs';
import { planGithubInstall } from '#runners/github/install.mjs';
import { directives, listFiles, readText, readYaml } from '#test/repo.mjs';

/** @import { InstallStep } from '#runners/types.d.ts' */

/**
 * @param {string} name - A unit; the daemon's, the jobs' and reviews' have
 * their own line
 * @returns {string}
 */
const deniedBy = name =>
  (/^vespiary(?:-agent@|-review@)?\.service/.test(name)
    ? UNIT_METADATA_DENY
    : METADATA_DENY
  ).replace('IPAddressDeny=', '');

/** The units that may reach the metadata service, and why. */
const EXEMPT = new Map([
  ['vespiary-user.service', 'a user manager may not load the filter'],
  ['coder-agent.service', "it signs in with the VM's identity"],
  ['vespiary-metadata.service', 'root loads the firewall rule, nothing else'],
  ['vespiary-dockerd.service', "a user unit: the user's slice has the line"],
  ['vespiary-ci-dockerd.service', "a user unit: the user's slice has the line"],
]);

/**
 * Asserts a service unit, or a slice where agents' containers run, denies the
 * metadata addresses, unless it is exempt or has no IP sockets at all.
 *
 * @param {string} name - The unit or drop-in
 * @param {string} text - Its text
 */
const assertDenied = (name, text) => {
  const unit = directives(text);
  if (unit.get('RestrictAddressFamilies')?.[0] === 'AF_UNIX') {
    return;
  }
  assert.deepEqual(unit.get('IPAddressDeny'), [deniedBy(name)], name);
};

/**
 * The service units, and drop-ins on users' slices, an install plan writes.
 *
 * @param {{ steps: InstallStep[] }} plan - The plan
 * @returns {[string, string][]} Name and text
 */
const planned = ({ steps }) =>
  steps.flatMap(step =>
    step.kind === 'write' &&
    /@?\.service$|\/user-\d+\.slice\.d\//.test(step.path)
      ? [
          /** @type {[string, string]} */ ([
            step.path.replace(/^\/etc\/systemd\/(?:system|user)\//, ''),
            step.content,
          ]),
        ]
      : []
  );

/**
 * Runs a block of the bare-metal guide's "Cloud VMs" as a root shell would,
 * with /etc and /run in a directory of its own.
 *
 * @param {number} index - Which block
 * @param {string} root - The directory
 * @param {string} standIns - Shell functions for what needs root
 * @returns {Promise<number | null>} Its exit status
 */
const runGuide = async (index, root, standIns) => {
  const guide = await readText('docs/deployment/bare-metal.md');
  const section = guide.split('\n### Cloud VMs\n')[1]?.split('\n## ')[0] ?? '';
  const block =
    [...section.matchAll(/```sh\n([\s\S]*?)```/g)][index]?.[1] ?? '';
  const script = block.replaceAll(/(?<=[\s"])\/(?=etc\/|run\/)/g, `${root}/`);
  const { status } = spawnSync('bash', ['-c', `${standIns}\n${script}`]);

  return status;
};

it('denies its own units the same addresses, but leaves them their IPv6 neighbours', () => {
  const added = UNIT_METADATA_DENY.split(/[= ]/).filter(
    range => !METADATA_DENY.split(/[= ]/).includes(range)
  );
  assert.deepEqual(added, ['fe80::a9fe:a9fe/128']);
  assert.ok(METADATA_DENY.includes(' fe80::/10 '));
  assert.ok(!UNIT_METADATA_DENY.includes('fe80::/10'));
});

describe('the cloud metadata service', async () => {
  const template = await readText(
    'deploy/coder/vm-azure/cloud-init/cloud-config.yaml.tftpl'
  );
  const cloudInit = parse(
    template.replaceAll(/(?<!\$)\$\{([a-z_]+)\}/g, 'sample')
  );
  /**
   * @param {string} path - A file cloud-init writes
   * @returns {any}
   */
  const written = path =>
    cloudInit.write_files.find((/** @type {any} */ file) => file.path === path)
      ?.content;

  it('is out of reach of every shipped unit that can run agents', async () => {
    const paths = await listFiles('deploy/systemd', name =>
      name.endsWith('.service')
    );
    assert.ok(paths.length > 10);
    for (const path of paths) {
      const name = path.split('/').at(-1) ?? '';
      if (!EXEMPT.has(name)) {
        const text = await readText(path);
        assertDenied(name, text);
      }
    }
  });

  it('is out of reach of every unit an installer writes', () => {
    const account = {
      home: '/var/lib/vespiary',
      user: 'vespiary',
      userHome: '/var/lib/vespiary',
    };
    const units = [
      ...[null, 'vespiary-agent'].map(agentUser => [
        `vespiary.service, agent user ${agentUser}`,
        renderUnit({ scope: 'system', ...account, agentUser }),
      ]),
      ...Object.entries({
        ...renderAgentUnits({ ...account, group: 'vespiary', port: 7700 }),
        ...renderReviewUnits({ ...account, group: 'vespiary', port: 7700 }),
      }).filter(([name]) => name.endsWith('.service')),
    ];
    assert.ok(units.some(([name]) => name === 'vespiary-agent@.service'));
    for (const [kind, plan] of Object.entries({
      claude: planRunnerInstall({ instances: 2 }),
      github: planGithubInstall({ maxSlots: 2, arch: 'x64' }, null),
      codex: planCodexInstall({ instances: 2 }),
    })) {
      const files = planned(plan);
      const slices = files.filter(([name]) => name.startsWith('user-'));
      assert.equal(slices.length, 2, kind);
      units.push(...files);
    }
    assert.ok(units.length > 12, `${units.length} units`);
    for (const [name = '', text = ''] of units) {
      if (!EXEMPT.has(name)) {
        assertDenied(name, text);
      }
    }
  });

  it('is asked of every module that renders a unit', async () => {
    const files = await listFiles(
      'src',
      name => name.endsWith('.mjs') && !name.endsWith('.test.mjs')
    );
    const rendering = [];
    for (const path of files) {
      const text = await readText(path);
      if (/^\s*'?\[Service\]/m.test(text)) {
        rendering.push(path);
      }
    }
    // A new one belongs in the test above, unless agents never run there: the
    // signer has no IP sockets, and the update helper runs the distribution's
    // package manager, which some clouds' mirrors identify by the metadata.
    assert.deepEqual(rendering, [
      'src/cli/capacity-units.mjs',
      'src/cli/systemd.mjs',
      'src/runners/claude/units.mjs',
      'src/runners/codex/units.mjs',
      'src/runners/github/units.mjs',
      'src/security/signer-setup.mjs',
      'src/updates/system-install.mjs',
    ]);
  });

  it("is out of reach of the Azure template's units", () => {
    const units = cloudInit.write_files.filter((/** @type {any} */ file) =>
      file.path.endsWith('.service')
    );
    assert.ok(units.length >= 4);
    for (const { path, content } of units) {
      const name = path.split('/').at(-1);
      if (!EXEMPT.has(name)) {
        assertDenied(name, content);
      }
    }
  });

  it('is closed by uid on the Azure VM, before a job starts', () => {
    const rules = written('/etc/vespiary/metadata.nft');
    const closed = [...rules.matchAll(/ip6? daddr \{ (.+?) \} reject/g)]
      .flatMap(match => match[1].split(', '))
      .map(address => address.replace(/^([^/]+)$/, '$1/HOST'));
    assert.deepEqual(
      closed.toSorted(),
      METADATA_ADDRESSES.map(range =>
        range.replace(/\/(?:32|128)$/, '/HOST')
      ).toSorted()
    );
    const limits = [...rules.matchAll(/meta skuid > (\d+) /g)].map(match =>
      Number(match[1])
    );
    assert.equal(limits.length, 2);
    for (const { name, uid } of cloudInit.users) {
      // The Coder agent runs as coder and needs the VM's identity.
      for (const limit of limits) {
        assert.equal(uid > limit, name !== 'coder', name);
      }
    }

    const unit = directives(
      written('/etc/systemd/system/vespiary-metadata.service')
    );
    assert.deepEqual(unit.get('RequiredBy'), ['vespiary-agent.socket']);
    assert.match(
      unit.get('Before')?.[0] ?? '',
      /network-pre\.target .*vespiary\.service vespiary-agent\.socket$/
    );
    const script = cloudInit.runcmd.join('\n');
    const loaded = script.indexOf('systemctl enable --now vespiary-metadata ');
    assert.ok(loaded > script.search(/apt-get install [^\n]*\bnftables\b/));
    for (const later of [
      'systemctl enable --now vespiary-agents.slice vespiary-agent.socket',
      'systemctl enable --now vespiary\n',
    ]) {
      assert.ok(loaded !== -1 && loaded < script.indexOf(later), later);
    }
  });

  it('leaves the daemon on the Azure VM up when the rule does not load', () => {
    const commands = cloudInit.runcmd;
    const rule = commands.findIndex((/** @type {string} */ command) =>
      command.includes('enable --now vespiary-metadata')
    );
    const daemon = commands.indexOf('systemctl enable --now vespiary');
    // The commands are one script, in which an earlier one said `set -eu`.
    const { stdout } = spawnSync(
      'sh',
      [
        '-c',
        `set -eu
systemctl() {
  case "$*" in *vespiary-metadata* | *vespiary-agent.socket*) return 1 ;; esac
  echo "$*"
}
${commands.slice(rule, daemon + 1).join('\n')}`,
      ],
      { encoding: 'utf8' }
    );
    assert.match(stdout, /^enable --now vespiary$/m);
  });

  it('is left out of open egress in the Helm chart, with the same addresses', async () => {
    const values = await readYaml('deploy/helm/vespiary/values.yaml');
    assert.deepEqual(values.networkPolicy.egress.except, [
      ...METADATA_ADDRESSES,
    ]);
    const member = await readYaml('deploy/helm/vespiary/ci/member-values.yaml');
    const [open] = member.networkPolicy.egress.to;
    for (const range of METADATA_ADDRESSES) {
      if (!range.includes(':')) {
        assert.ok(open.ipBlock.except.includes(range), range);
      }
    }
  });

  it('has a guide for names that switches a machine over only once they are answered', async () => {
    const cloud = 'nameserver 169.254.169.254\n';
    for (const failing of ['apt-get', 'systemctl', 'resolvectl', '']) {
      const root = await mkdtemp(join(tmpdir(), 'names-'));
      try {
        const resolvConf = join(root, 'etc/resolv.conf');
        await mkdir(join(root, 'etc'));
        await writeFile(resolvConf, cloud);
        const standIns = ['apt-get', 'systemctl', 'resolvectl']
          .map(name => `${name}() { return ${name === failing ? 1 : 0}; }`)
          .join('\n');
        const status = await runGuide(0, root, standIns);
        if (failing) {
          const kept = await readFile(resolvConf, 'utf8');
          assert.notEqual(status, 0, failing);
          assert.equal(kept, cloud, failing);
          continue;
        }

        assert.equal(status, 0);
        const link = await readlink(resolvConf);
        assert.equal(link, join(root, 'run/systemd/resolve/stub-resolv.conf'));

        // Behind the local resolver a second run keeps the cloud's server.
        await rm(resolvConf);
        await writeFile(resolvConf, 'nameserver 127.0.0.53\n');
        const again = await runGuide(0, root, standIns);
        assert.notEqual(again, 0);
        const conf = await readFile(
          join(root, 'etc/systemd/resolved.conf.d/cloud.conf'),
          'utf8'
        );
        assert.equal(conf, '[Resolve]\nDNS=169.254.169.254\n');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it('has a guide for what the units cannot cover, with the same line', async () => {
    const root = await mkdtemp(join(tmpdir(), 'slice-'));
    try {
      const units = join(root, 'etc/systemd/system');
      await mkdir(units, { recursive: true });
      // Without a uid the line would be on every user's slice.
      const nobody = await runGuide(1, root, 'id() { return 1; }');
      const none = await readdir(units);
      assert.notEqual(nobody, 0);
      assert.deepEqual(none, []);
      const status = await runGuide(
        1,
        root,
        'id() { echo 1001; }\nsystemctl() { return 0; }'
      );
      assert.equal(status, 0);
      const text = await readFile(
        join(units, 'user-1001.slice.d/vespiary.conf'),
        'utf8'
      );
      assert.equal(text, `[Slice]\n${UNIT_METADATA_DENY}\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("asks Coder for agents whose token gets none of the owner's keys", async () => {
    for (const path of ['docker', 'vm-azure']) {
      const main = await readText(`deploy/coder/${path}/main.tf`);
      const agent =
        /resource "coder_agent" "main" \{([\s\S]*?)\n\}/.exec(main)?.[1] ?? '';
      assert.match(agent, /^\s*api_key_scope\s+= "no_user_data"$/m, path);
      // Or Git over SSH would ask Coder for that key, and stop without it.
      assert.match(
        agent,
        /\n {2}env = \{\n {4}GIT_SSH_COMMAND = "ssh"\n {2}\}/
      );
      // The provider has it since 2.20.0 at the latest.
      assert.match(
        main,
        /source {2}= "coder\/coder"\n\s+version = ">= 2\.20\.0,/,
        path
      );
    }
  });

  it("leaves the Coder agent's debug server off", async () => {
    const unit = directives(written('/etc/systemd/system/coder-agent.service'));
    assert.ok(unit.get('Environment')?.includes('CODER_AGENT_DEBUG_ADDRESS='));
    const main = await readText('deploy/coder/docker/main.tf');
    assert.match(main, /^\s*env\s+= \[.*"CODER_AGENT_DEBUG_ADDRESS="\]$/m);
  });

  it("says in the Coder Docker template's guides whom to use it with", async () => {
    const guide = await readText('docs/deployment/coder.md');
    const section = guide
      .split('## Docker template')[1]
      ?.split('\n## ')[0]
      ?.replaceAll(/\s+/g, ' ');
    const readme = await readText('deploy/coder/docker/README.md');
    for (const text of [section, readme.replaceAll(/\s+/g, ' ')]) {
      assert.match(text ?? '', /the credentials given in the current build/);
      assert.match(text ?? '', /only with repositories and people you trust/);
    }
  });
});
