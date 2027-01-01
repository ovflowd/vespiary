import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import { SYSTEM_HARDENING } from '#cli/constants.mjs';
import { AGENT_CLIS } from '#test/constants.mjs';
import { directives, readText } from '#test/repo.mjs';
import { fakeSigstore } from '#test/sigstore.mjs';

/** @import { SpawnSyncReturns } from 'node:child_process' */

/**
 * An AppArmor profile's rules: its lines without comments and blanks.
 * @param {string} text
 * @returns {string[]}
 */
const profileRules = text =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));

describe('Coder template for Azure VMs', async () => {
  const main = await readText('deploy/coder/vm-azure/main.tf');
  const template = await readText(
    'deploy/coder/vm-azure/cloud-init/cloud-config.yaml.tftpl'
  );
  const call =
    /templatefile\("\$\{path\.module\}\/cloud-init\/cloud-config\.yaml\.tftpl", \{([\s\S]*?)\}\)/.exec(
      main
    );
  const passed = [...(call?.[1] ?? '').matchAll(/^\s*([a-z_]+)\s*=/gm)]
    .map(match => match[1])
    .toSorted();
  const used = [
    ...new Set(
      [...template.matchAll(/(?<!\$)\$\{([a-z_]+)\}/g)].map(match => match[1])
    ),
  ].toSorted();

  it('passes exactly the variables the cloud-init template reads', () => {
    assert.ok(call, 'templatefile() call not found');
    assert.deepEqual(passed, used);
  });

  const rendered = template.replaceAll(
    /(?<!\$)\$\{([a-z_]+)\}/g,
    (_match, name) => `sample-${name}`
  );
  const config = parse(rendered);

  it('renders to a cloud-config document', () => {
    assert.match(rendered, /^#cloud-config\n/);
    assert.ok(Array.isArray(config.runcmd));
    assert.deepEqual(config.mounts, [['LABEL=vespiary_home', '/home']]);
  });

  it('gives the vespiary user no sudo', () => {
    const user = config.users.find(
      (/** @type {any} */ entry) => entry.name === 'vespiary'
    );
    assert.ok(user);
    assert.equal(user.sudo, undefined);
    assert.ok(!String(user.groups ?? '').includes('sudo'));
  });

  it('gives every user an integer uid and no deprecated key, which would leave cloud-init degraded', () => {
    assert.ok(config.users.length > 0);
    for (const user of config.users) {
      // cloud-init 22.3 deprecated a string uid, and 18.3 to 24.2 the
      // hyphenated keys.
      assert.ok(
        Number.isInteger(user.uid),
        `${user.name}'s uid is ${JSON.stringify(user.uid)}`
      );
      for (const key of Object.keys(user)) {
        assert.doesNotMatch(key, /-/, `${user.name}: ${key}`);
      }
    }
  });

  it('attaches the data disk with no host cache and counts on no stop hook', () => {
    const attachment =
      /resource "azurerm_virtual_machine_data_disk_attachment" "home" \{([\s\S]*?)\n\}/.exec(
        main
      )?.[1] ?? '';
    // Azure refuses a host cache on disks over 4095 GB, which home_size allows.
    assert.match(attachment, /^\s*caching\s+= "None"$/m);
    // A stop detaches the disk from the running VM: azurerm 4.26 stopped
    // powering the VM off before deleting it, 5.0 removed graceful_shutdown,
    // and Coder does not document running stop scripts before Terraform
    // (docs/deployment/coder.md#stopping-a-workspace).
    assert.doesNotMatch(main, /graceful_shutdown|run_on_stop/);
  });

  it('installs its packages from runcmd, because its final modules leave out the one that reads packages:', () => {
    assert.deepEqual(config.cloud_final_modules, [['scripts-user', 'always']]);
    assert.equal(config.packages, undefined, 'packages: never runs');
    assert.equal(
      config.package_update,
      undefined,
      'package_update: never runs'
    );
    const update = config.runcmd.findIndex((/** @type {string} */ line) =>
      /apt-get update/.test(line)
    );
    const install = config.runcmd.findIndex((/** @type {string} */ line) =>
      /apt-get install/.test(line)
    );
    assert.ok(update !== -1 && update < install);
    for (const pkg of [
      'bubblewrap',
      'ca-certificates',
      'curl',
      'git',
      'libatomic1',
      'openssh-client',
      'tmux',
      'xz-utils',
    ]) {
      assert.match(
        config.runcmd[install],
        new RegExp(`\\b${pkg}\\b`),
        `${pkg} is not installed`
      );
    }
    const node = config.runcmd.findIndex((/** @type {string} */ line) =>
      /nodejs\.org/.test(line)
    );
    assert.ok(
      install < node,
      'Node.js is unpacked before xz-utils is installed'
    );
  });

  it('accepts exactly the Node.js versions Vespiary supports', async () => {
    const condition =
      /condition\s+=\s+can\(regex\("(.+)", var\.node_version\)\)/.exec(
        main
      )?.[1] ?? '';
    const pattern = new RegExp(condition.replaceAll('\\\\', '\\'));
    const manifest = await readText('package.json');
    assert.equal(JSON.parse(manifest).engines.node, '>=26.13.0');
    for (const version of [
      '26.13.0',
      '26.20.0',
      '26.100.1',
      '27.0.0',
      '30.0.0',
    ]) {
      assert.match(version, pattern, version);
    }
    for (const version of [
      '26.12.1',
      '26.0.0',
      '24.24.0',
      '26.13',
      'v26.13.0',
    ]) {
      assert.doesNotMatch(version, pattern, version);
    }
  });

  it("names the agents it can install in the parameter's description", () => {
    const block =
      /data "coder_parameter" "agents" \{([\s\S]*?)\n\}/.exec(main)?.[1] ?? '';
    const description = /description\s+=\s+"([^"]+)"/.exec(block)?.[1] ?? '';
    for (const name of /\(\(([a-z|]+)\)/.exec(block)?.[1]?.split('|') ?? []) {
      assert.ok(
        description.includes(name),
        `${name} is accepted but not described`
      );
    }
  });

  it('checks Node against SHASUMS256.txt, runs init with the bootstrap config and starts the service', () => {
    const script = config.runcmd.join('\n');
    assert.match(script, /SHASUMS256\.txt/);
    assert.match(script, /sha256sum --check --strict/);
    assert.match(
      script,
      /\[ -e \/home\/vespiary\/config\.yaml \] \|\| set -- sample-first_start_args\n/
    );
    assert.match(
      script,
      /vespiary init sample-accept_terms --config \/etc\/vespiary\/bootstrap\.yaml --non-interactive "\$@" sample-init_args/
    );
    const ready = script.indexOf('[ ! -S /home/vespiary/run/vespiary.sock ]');
    assert.ok(ready > script.indexOf('systemctl enable --now vespiary\n'));
    for (const kind of ['agents', 'runners']) {
      assert.ok(
        script.indexOf(
          `VESPIARY_HOME=/home/vespiary /usr/local/bin/vespiary install ${kind}`
        ) > ready
      );
    }
    assert.match(
      script,
      /systemctl enable --now vespiary-agents\.slice vespiary-agent\.socket vespiary-memory\.socket\nsystemctl enable --now vespiary\.socket\nsystemctl enable --now vespiary$/m
    );
  });

  it('waits on its first boot until the workspace has joined, before it runs init and starts Vespiary', () => {
    const step = config.runcmd.find((/** @type {string} */ line) =>
      line.includes('sample-first_start_args')
    );
    assert.match(
      step,
      /^if \[ "sample-joins" = true \] && \[ ! -e \/home\/vespiary\/config\.yaml \]; then\n\s+touch (\/run\/vespiary-join)\n\s+while \[ -e \1 \]; do sleep 2; done\nfi\nset --\n/
    );
    const script = block(main, 'resource "coder_script"', 'join');
    assert.match(
      script,
      /until \[ -e \/run\/vespiary-join \] \|\| sudo test -e \/home\/vespiary\/config\.yaml; do/
    );
    const init = script.indexOf('vespiary init');
    assert.ok(init !== -1 && init < script.indexOf('rm -f /run/vespiary-join'));
  });

  it("runs jobs as vespiary-agent, in vespiary's group and without sudo", () => {
    const agent = config.users.find(
      (/** @type {any} */ entry) => entry.name === 'vespiary-agent'
    );
    assert.equal(agent.primary_group, 'vespiary');
    assert.equal(agent.sudo, undefined);
    assert.equal(agent.shell, '/usr/sbin/nologin');
    const unit = config.write_files.find(
      (/** @type {any} */ file) =>
        file.path === '/etc/systemd/system/vespiary.service'
    );
    assert.match(
      unit.content,
      /^Environment=VESPIARY_AGENT_USER=vespiary-agent$/m
    );
    assert.match(unit.content, /^Environment=VESPIARY_HOME=\/home\/vespiary$/m);
    assert.match(unit.content, /^UMask=0007$/m);
  });

  it("runs the terminal's CLI with vespiary.service's home, PATH and agent user", () => {
    const unit = config.write_files.find(
      (/** @type {any} */ file) =>
        file.path === '/etc/systemd/system/vespiary.service'
    );
    const service = new Map(
      [...unit.content.matchAll(/^Environment=([A-Z_]+)=(.*)$/gm)].map(
        match => [match[1], match[2]]
      )
    );
    const shortcut = config.write_files.find(
      (/** @type {any} */ file) => file.path === '/etc/profile.d/vespiary.sh'
    );
    const sudo =
      /sudo -u vespiary -H env (.*?) \/usr\/local\/bin\/vespiary "\$@"/.exec(
        shortcut.content
      )?.[1] ?? '';
    const given = new Map(
      sudo.split(' ').map(pair => {
        const [name = '', ...value] = pair.split('=');
        return [name, value.join('=')];
      })
    );
    for (const name of ['VESPIARY_HOME', 'PATH', 'VESPIARY_AGENT_USER']) {
      assert.ok(service.get(name), `the unit sets no ${name}`);
      assert.equal(given.get(name), service.get(name), name);
    }
    // vespiary's own login shell keeps its PATH, with the unit's dirs first.
    const own = /export PATH=(.*):\$PATH$/m.exec(shortcut.content)?.[1] ?? '';
    for (const dir of (service.get('PATH') ?? '').split(':')) {
      if (dir.startsWith('/home/vespiary/')) {
        assert.ok(own.split(':').includes(dir), dir);
      }
    }
    assert.match(
      shortcut.content,
      new RegExp(
        `^\\s*export VESPIARY_HOME=${service.get('VESPIARY_HOME')} VESPIARY_AGENT_USER=${service.get('VESPIARY_AGENT_USER')}$`,
        'm'
      )
    );
    // config.yaml has it too, for a CLI started any other way.
    assert.match(
      main,
      new RegExp(
        `bootstrap = yamlencode\\(\\{\\n\\s+executor = \\{\\n\\s+agentUser = "${service.get('VESPIARY_AGENT_USER')}"`
      )
    );
  });

  for (const name of [
    'vespiary.socket',
    'vespiary-agent.socket',
    'vespiary-agent@.service',
    'vespiary.slice',
    'vespiary-agents.slice',
    'vespiary-memory.socket',
    'vespiary-memory@.service',
  ]) {
    it(`writes deploy/systemd/${name} with the VM's paths`, async () => {
      const text = await readText(`deploy/systemd/${name}`);
      const shipped = directives(text);
      const file = config.write_files.find(
        (/** @type {any} */ entry) =>
          entry.path === `/etc/systemd/system/${name}`
      );
      assert.ok(file, `${name} is not written`);
      const vm = directives(file.content);
      for (const [key, values] of shipped) {
        if (key === 'ExecStart' || key === 'Environment') {
          continue;
        }
        const expected = values.map(value =>
          value.replaceAll('/var/lib/vespiary', '/home/vespiary')
        );
        assert.deepEqual(vm.get(key), expected, key);
      }
      // Not shipped in any of them, since bubblewrap fails under it.
      assert.equal(vm.get('RestrictSUIDSGID'), undefined);
    });
  }

  it('runs the daemon as vespiary behind vespiary.socket and keeps jobs alive across restarts', () => {
    const unit = config.write_files.find(
      (/** @type {any} */ file) =>
        file.path === '/etc/systemd/system/vespiary.service'
    );
    assert.match(unit.content, /^User=vespiary$/m);
    assert.match(unit.content, /^Requires=vespiary\.socket$/m);
    assert.match(unit.content, /^After=vespiary\.socket$/m);
    assert.match(unit.content, /^KillMode=process$/m);
    assert.match(unit.content, /^NoNewPrivileges=yes$/m);
  });

  it('hardens the daemon like deploy/systemd/vespiary.service, without RestrictSUIDSGID', async () => {
    const shippedText = await readText('deploy/systemd/vespiary.service');
    const shipped = directives(shippedText);
    const unit = config.write_files.find(
      (/** @type {any} */ file) =>
        file.path === '/etc/systemd/system/vespiary.service'
    );
    const vm = directives(unit.content);
    assert.equal(vm.get('RestrictSUIDSGID'), undefined);
    for (const line of SYSTEM_HARDENING.filter(Boolean)) {
      const [key = ''] = line.split('=');
      assert.deepEqual(vm.get(key), shipped.get(key), key);
    }
  });

  it('installs deploy/apparmor/bwrap and loads it only where AppArmor restricts user namespaces', async () => {
    const profile = await readText('deploy/apparmor/bwrap');
    const file = config.write_files.find(
      (/** @type {any} */ entry) => entry.path === '/etc/apparmor.d/bwrap'
    );
    assert.ok(file, 'the bwrap profile is not written');
    assert.deepEqual(profileRules(file.content), profileRules(profile));
    assert.ok(profileRules(profile).includes('userns,'));
    const install = config.runcmd.findIndex((/** @type {string} */ line) =>
      /apt-get install/.test(line)
    );
    const load = config.runcmd.findIndex((/** @type {string} */ line) =>
      /apparmor_parser -r \/etc\/apparmor\.d\/bwrap/.test(line)
    );
    assert.ok(
      install < load,
      'the profile is not loaded after bubblewrap is installed'
    );
    assert.match(
      config.runcmd[load],
      /\[ -e \/proc\/sys\/kernel\/apparmor_restrict_unprivileged_userns \]/
    );
  });

  it('installs Vespiary from its GitHub release, checked against SHA256SUMS, or packs main from a clone', () => {
    assert.match(
      main,
      /variable "vespiary_version" \{[\s\S]*?default\s+= "latest"[\s\S]*?condition\s+= can\(regex\("\^\(latest\|main\|/
    );
    const block = config.runcmd.find((/** @type {string} */ line) =>
      /npm install --global --prefix \/usr\/local/.test(line)
    );
    assert.ok(block, 'no step installs Vespiary');
    assert.match(block, /^version='sample-vespiary_version'$/m);
    assert.match(
      block,
      /releases=https:\/\/github\.com\/ovflowd\/vespiary\/releases\n/
    );
    assert.match(block, /"\$releases\/latest\/download\/SHA256SUMS"/);
    assert.match(block, /"\$releases\/download\/v\$version\/SHA256SUMS"/);
    assert.match(
      block,
      /"\$releases\/download\/v\$release\/\$tarball"\n\s*\(cd "\$work" && awk -v file="\$tarball" 'substr\(\$0, 67\) == file' SHA256SUMS \| sha256sum --check --strict\)/
    );
    assert.match(
      block,
      /npm pack --ignore-scripts --pack-destination "\$work"/
    );
    assert.match(block, /--no-audit "\$work"\/vespiary-\*\.tgz$/m);
    // Only a release has build provenance, and nothing of one installs
    // without it. The proof kept on the /home disk is checked like a new one.
    assert.match(
      block,
      /provenance\(\) \{ node --use-env-proxy \/usr\/local\/lib\/vespiary-release-provenance\.mjs "\$work\/\$tarball" "\$release" "\$1"; \}\n\s*if ! provenance "\$kept" 2>\/dev\/null; then\n\s*curl [^\n]*attestations\/sha256:\$digest\?predicate_type=provenance"\n\s*provenance "\$work\/attestations\.json"\n\s*install -m 0644 "\$work\/attestations\.json" "\$kept"\n\s*fi\n\s*fi\n/
    );
    assert.match(block, /^\s*kept=\/home\/\.vespiary-provenance\.json$/m);
    const check = config.write_files.find(
      (/** @type {any} */ file) =>
        file.path === '/usr/local/lib/vespiary-release-provenance.mjs'
    );
    assert.equal(check?.encoding, 'gz+b64');
    assert.match(
      main,
      /provenance\s+= base64gzip\(file\("\$\{path\.module\}\/cloud-init\/release-provenance\.mjs"\)\)/
    );
    // An npm spec would install from the registry, where Vespiary is not.
    assert.doesNotMatch(template, /vespiary@|vespiary_package/);
  });

  it(
    'asks GitHub for the provenance of a release once, then checks the proof it kept',
    { skip: process.platform !== 'linux' },
    async () => {
      const block = config.runcmd.find((/** @type {string} */ line) =>
        /npm install --global --prefix \/usr\/local/.test(line)
      );
      const [step = ''] =
        /^ *digest=\$\(sha256sum [\s\S]*?^ *fi$/m.exec(block) ?? [];
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-azure-'));
      const at = (/** @type {string} */ name) => join(dir.path, name);
      const sigstore = fakeSigstore();
      const digest = createHash('sha256').update('release').digest('hex');
      const module = await readText(
        'deploy/coder/vm-azure/cloud-init/release-provenance.mjs'
      );
      await writeFile(at('check.mjs'), sigstore.pin(module));
      await writeFile(at('vespiary-9.9.9.tgz'), 'release');
      await writeFile(
        at('listed.json'),
        JSON.stringify(sigstore.attest(digest, '9.9.9'))
      );
      const script = [
        'set -eu',
        `curl() { echo asked >> '${at('asked')}'; [ -z "$LIMITED" ] || return 22; while [ "$1" != -o ]; do shift; done; cp '${at('listed.json')}' "$2"; }`,
        `work='${dir.path}' tarball=vespiary-9.9.9.tgz release=9.9.9`,
        step
          .replace('/usr/local/lib/vespiary-release-provenance.mjs', () =>
            at('check.mjs')
          )
          .replace('/home/.vespiary-provenance.json', () => at('kept.json')),
      ].join('\n');
      /**
       * @param {string} limited - Set when GitHub refuses
       * @returns {SpawnSyncReturns<string>} One workspace start's check
       */
      const start = limited =>
        spawnSync('sh', ['-c', script], {
          encoding: 'utf8',
          env: {
            PATH: `${AGENT_CLIS}:${dirname(process.execPath)}:/usr/bin:/bin`,
            LIMITED: limited,
          },
          timeout: 30_000,
        });
      const asked = async () => {
        const calls = await readFile(at('asked'), 'utf8');

        return calls.split('\n').length - 1;
      };

      const first = start('');
      assert.equal(first.status, 0, first.stderr);
      const later = start('1');
      assert.equal(later.status, 0, later.stderr);
      let count = await asked();
      assert.equal(count, 1);

      // A kept file is no proof by itself.
      await writeFile(at('kept.json'), '{"attestations":[]}');
      const spoiled = start('1');
      assert.notEqual(spoiled.status, 0);
      count = await asked();
      assert.equal(count, 2);
    }
  );

  it('sets up the GPU only with the gpu parameter, after Vespiary is installed and before the units load', () => {
    assert.match(
      main,
      /data "coder_parameter" "gpu" \{[\s\S]*?type\s+= "bool"/
    );
    const find = (/** @type {RegExp} */ pattern) =>
      config.runcmd.findIndex((/** @type {string} */ line) =>
        pattern.test(line)
      );
    const npm = find(/npm install --global/);
    const gpu = find(/vespiary install gpu/);
    const reload = find(/^systemctl daemon-reload$/);
    assert.ok(npm < gpu && gpu < reload);
    const block = config.runcmd[gpu];
    assert.match(block, /^if \[ "sample-gpu" = true \]; then$/m);
    assert.match(
      block,
      /vespiary install gpu --user vespiary-agent --docker rootful/
    );
    // Labelled gpu only by the owner, once jobs have a Docker: an env
    // override would also replace the labels in config.yaml.
    assert.doesNotMatch(config.runcmd.join('\n'), /VESPIARY_NODE_LABELS/);
    assert.match(main, /Standard_NC4as_T4_v3/);
    // The docker group is root on the VM: no checkbox may hand it to jobs.
    const all = config.runcmd.join('\n');
    assert.doesNotMatch(all, /usermod[^\n]*\bdocker\b/);
    assert.doesNotMatch(all, /-aG[^\n]*docker[^\n]*vespiary-agent/);
    assert.doesNotMatch(all, /gpasswd[^\n]*docker/);
    const agent = config.users.find(
      (/** @type {{ name?: string }} */ user) => user.name === 'vespiary-agent'
    );
    assert.doesNotMatch(String(agent?.groups ?? ''), /docker/);
  });

  it('puts no credential in the custom data', () => {
    assert.doesNotMatch(
      main,
      /variable "[a-z_]*(token|key|password|secret)[a-z_]*"/
    );
    assert.doesNotMatch(template, /API_KEY|TOKEN=|PASSWORD/);
  });
});

describe('Coder template for Docker', async () => {
  const main = await readText('deploy/coder/docker/main.tf');

  it('runs the container as uid 10001 with no capabilities and the data on a volume', () => {
    assert.match(main, /user\s+=\s+"10001:10001"/);
    assert.match(main, /drop = \["ALL"\]/);
    assert.match(main, /no-new-privileges:true/);
    assert.match(main, /container_path = "\/var\/lib\/vespiary"/);
  });

  it('keeps tini as PID 1, runs init with the seed and every flag before the daemon, and hides the credentials from it', () => {
    assert.match(main, /entrypoint = \["\/usr\/bin\/tini", "--", "sh", "-c"/);
    const script = /script\s+=\s+<<-EOT([\s\S]*?)EOT/.exec(main)?.[1] ?? '';
    assert.ok(
      script.indexOf('vespiary init') < script.indexOf('vespiary daemon')
    );
    assert.match(
      script,
      /\[ -e \/var\/lib\/vespiary\/config\.yaml \] \|\| set -- \$\{local\.first_start_args\}\n/
    );
    assert.match(
      script,
      /vespiary init --config "\$seed" --non-interactive "\$@" \$\{local\.init_args\}/
    );
    assert.match(
      main,
      /init_args {8}= join\(" ", \[for arg in concat\(local\.chat_flags, local\.credential_flags\)/
    );
    assert.match(
      script,
      /nohup env -u CODER_AGENT_TOKEN -u GIT_ASKPASS -u GIT_SSH_COMMAND \$\{join\(" ", \[for name in keys\(local\.credentials\) : "-u \$\{name\}"\]\)\} sh -c/
    );
  });
});

const TEMPLATES = ['deploy/coder/docker', 'deploy/coder/vm-azure'];

/**
 * @param {string} main
 * @param {string} kind
 * @param {string} name
 * @returns {string}
 */
const block = (main, kind, name) =>
  new RegExp(`${kind} "${name}" \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(main)?.[0] ??
  '';

/**
 * @param {string} main
 * @returns {string[]}
 */
const parameterNames = main =>
  [...main.matchAll(/^data "coder_parameter" "([a-z_]+)"/gm)].map(
    match => match[1] ?? ''
  );

/**
 * @param {string} main
 * @returns {string}
 */
const localsText = main =>
  [...main.matchAll(/^locals \{\n([\s\S]*?)\n\}\n/gm)]
    .map(match => match[1])
    .join('\n');

describe('Coder template bootstrap', async () => {
  const [docker = '', azure = ''] = await Promise.all(
    TEMPLATES.map(dir => readText(`${dir}/main.tf`))
  );
  const initSource = await readText('src/cli/commands/init.mjs');
  const initFlags = new Set(
    [...initSource.matchAll(/\.option\(\s*["'](--[a-z-]+)/g)].map(
      match => match[1]
    )
  );
  const credentialNames = [
    ...localsText(docker).matchAll(/^\s+(VESPIARY_INIT_[A-Z_]+)\s+=/gm),
  ].map(match => match[1]);

  it('takes the owner, the orchestrator mode, several projects, the dashboard URL, accounts and chat channels', () => {
    const names = parameterNames(docker);
    for (const name of [
      'owner',
      'orchestrator_mode',
      'projects',
      'public_url',
      'whatsapp',
      'chat_groups',
    ]) {
      assert.ok(names.includes(name), name);
    }
    for (const name of [
      'claude_credential',
      'openai_api_key',
      'xai_api_key',
      'perplexity_api_key',
    ]) {
      assert.ok(names.includes(name), name);
    }
    for (const name of [
      'telegram_bot_token',
      'discord_bot_token',
      'slack_bot_token',
      'slack_app_token',
    ]) {
      assert.ok(names.includes(name), name);
    }
  });

  it('declares the same bootstrap parameters and flags in both templates', () => {
    const shared = parameterNames(docker).filter(
      name => !/^(orchestrator|swarm)(_model)?$|^max_jobs$/.test(name)
    );
    for (const name of shared) {
      assert.equal(
        block(azure, 'data "coder_parameter"', name),
        block(docker, 'data "coder_parameter"', name),
        name
      );
    }
    for (const name of [
      'credentials',
      'given_credentials',
      'first_start_flags',
      'chat_flags',
      'credential_flags',
    ]) {
      const pattern = new RegExp(
        `^ {2}${name}\\s+=[\\s\\S]*?(?=^ {2}[a-z_#])`,
        'm'
      );
      assert.equal(
        pattern.exec(localsText(azure))?.[0],
        pattern.exec(localsText(docker))?.[0],
        name
      );
    }
    for (const main of [docker, azure]) {
      assert.match(
        main,
        /mode {5}= data\.coder_parameter\.orchestrator_mode\.value/
      );
      assert.match(
        block(main, 'resource "coder_env"', 'credentials'),
        /for_each = local\.given_credentials/
      );
    }
  });

  it('passes init only flags it has, with valid providers', async () => {
    const { PROVIDER_IDS } = await import('#config/constants.mjs');
    const locals = localsText(docker);
    const used = new Set(
      [...locals.matchAll(/"(--[a-z-]+)"/g)].map(match => match[1])
    );
    assert.ok(used.size >= 10);
    for (const flag of used) {
      assert.ok(initFlags.has(flag), `${flag} is not a vespiary init flag`);
    }
    for (const [, provider] of locals.matchAll(/"--account", "([a-z]+)/g)) {
      assert.ok(
        /** @type {readonly string[]} */ (PROVIDER_IDS).includes(
          provider ?? ''
        ),
        provider
      );
    }
  });

  it('keeps credentials ephemeral, as env: references, and out of cloud-init', () => {
    const secrets = [
      'claude_credential',
      'openai_api_key',
      'xai_api_key',
      'perplexity_api_key',
      'join_code',
    ].concat([
      'telegram_bot_token',
      'discord_bot_token',
      'slack_bot_token',
      'slack_app_token',
    ]);
    for (const main of [docker, azure]) {
      for (const name of secrets) {
        const parameter = block(main, 'data "coder_parameter"', name);
        assert.match(parameter, /ephemeral\s+=\s+true/, name);
        assert.match(parameter, /mutable\s+=\s+true/, name);
      }
    }
    const credentialFlags =
      /credential_flags = concat\(([\s\S]*?)\n {2}\)/.exec(
        localsText(docker)
      )?.[1] ?? '';
    assert.doesNotMatch(
      credentialFlags,
      /\.value\]/,
      "a credential's value is on the command line"
    );
    for (const name of credentialNames) {
      // The join code goes in on the first start only, with the address.
      const flags =
        name === 'VESPIARY_INIT_JOIN_CODE'
          ? localsText(docker)
          : credentialFlags;
      assert.ok(flags.includes(`env:${name}`), name);
    }
    assert.equal(credentialNames.length, secrets.length);
    const call = /templatefile\([\s\S]*?\}\)/.exec(azure)?.[0] ?? '';
    assert.doesNotMatch(call, /credential/);
    assert.doesNotMatch(
      / init_args\s+= .*/.exec(azure)?.[0] ?? '',
      /credential/
    );
    const script = block(azure, 'resource "coder_script"', 'credentials');
    assert.match(
      script,
      /sudo --preserve-env=\$\{join\(",", keys\(local\.given_credentials\)\)\}/
    );
    assert.match(
      script,
      /vespiary init --non-interactive \$\{local\.credential_args\}/
    );
  });

  it('seeds maxConcurrentJobs as a number, since parameter values are strings', () => {
    for (const main of [docker, azure]) {
      assert.match(
        main,
        /maxConcurrentJobs = tonumber\(data\.coder_parameter\.max_jobs\.value\)/
      );
    }
  });

  it('refuses half a Slack app before the build', () => {
    for (const main of [docker, azure]) {
      assert.match(
        block(main, 'resource "coder_agent"', 'main'),
        /condition\s+= \(data\.coder_parameter\.slack_bot_token\.value == ""\) == \(data\.coder_parameter\.slack_app_token\.value == ""\)/
      );
    }
  });
});

describe('Coder templates', () => {
  for (const dir of TEMPLATES) {
    it(`${dir} offers every provider that can orchestrate or run jobs, with a model`, async () => {
      const main = await readText(`${dir}/main.tf`);
      assert.match(
        main,
        /providers = \{\s+perplexity = \{\s+enabled = contains\(\[data\.coder_parameter\.orchestrator\.value, data\.coder_parameter\.swarm\.value\], "perplexity"\)/
      );
      for (const role of ['orchestrator', 'swarm']) {
        const parameter = block(main, 'data "coder_parameter"', role);
        const values = [...parameter.matchAll(/value = "([a-z]+)"/g)]
          .map(match => match[1])
          .toSorted();
        assert.deepEqual(
          values,
          ['claude', 'codex', 'grok', 'opencode', 'perplexity'],
          role
        );
        assert.match(
          parameter,
          /mutable\s+=\s+false/,
          `${role} can be changed in Coder, but only seeds the first start`
        );
        assert.match(
          main,
          new RegExp(`data "coder_parameter" "${role}_model"`)
        );
      }
    });

    it(`${dir} keys its data by the workspace id and opens the dashboard as an app`, async () => {
      const main = await readText(`${dir}/main.tf`);
      const data = dir.endsWith('docker')
        ? /resource "docker_volume" "data" \{\s+name = "([^"]+)"/.exec(
            main
          )?.[1]
        : /prefix = "([^"]+)"/.exec(main)?.[1];
      assert.ok(
        data?.includes('${data.coder_workspace.me.id}'),
        `${data} changes with a rename`
      );
      assert.doesNotMatch(data ?? '', /\.name\}/);
      const app =
        /resource "coder_app" "dashboard" \{([\s\S]*?)\n\}/.exec(main)?.[1] ??
        '';
      assert.match(app, /url\s+=\s+"http:\/\/localhost:7700"/);
      assert.match(app, /subdomain\s+=\s+true/);
      assert.match(app, /url\s+=\s+"http:\/\/localhost:7700\/healthz"/);
    });
  }
});
