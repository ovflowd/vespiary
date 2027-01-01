import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';

import { applyGpuPlan, stepCommand } from '../gpu/apply.mjs';
import { detectGpuHost, parseLspci, parseOsRelease } from '../gpu/detect.mjs';
import { planGpuInstall } from '../gpu/plan.mjs';
import { printGpu } from '../gpu/print.mjs';
import { gpuTarget, hasNvidiaRuntime } from '../gpu/target.mjs';
import { cli, fakeBin, tempDir } from './fixtures/cli.mjs';

/** @import { GpuStep } from '../gpu/types.d.ts' */
/** @import { GpuHost, GpuPlan } from '../types.d.ts' */
/** @import { GpuTarget } from '../gpu/plan.mjs' */

const LSPCI = [
  '00:02.0 VGA compatible controller: Intel Corporation UHD Graphics 630',
  '01:00.0 3D controller: NVIDIA Corporation TU104GL [Tesla T4] (rev a1)',
  '03:00.0 Display controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 31',
  '00:1f.3 Audio device: Intel Corporation Cannon Lake PCH cAVS',
].join('\n');

/**
 * A Linux host with an NVIDIA GPU, overridden by `extra`.
 * @param {Partial<GpuHost>} [extra]
 * @returns {GpuHost}
 */
const nvidiaHost = (extra = {}) => ({
  platform: 'linux',
  vendor: 'nvidia',
  gpus: ['Tesla T4'],
  driverLoaded: true,
  driverVersion: '580.65',
  distro: { id: 'ubuntu', family: 'debian' },
  docker: { installed: true, rootless: false },
  toolkit: false,
  noCgroups: false,
  deviceGroups: [],
  ...extra,
});

/**
 * The agent user's rootful Docker on a node labelled gpu.
 * @param {Partial<GpuTarget>} [extra]
 * @returns {GpuTarget}
 */
const target = (extra = {}) => ({
  user: 'vespiary-agent',
  home: '/nonexistent',
  self: false,
  rootless: false,
  runtimeConfigured: false,
  userGroups: ['vespiary'],
  labels: ['gpu'],
  ...extra,
});

/**
 * The toolkit step on a distro family.
 * @param {any} family
 * @returns {GpuStep | undefined}
 */
const pkg = family =>
  planGpuInstall(
    nvidiaHost({ distro: { id: 'x', family } }),
    target()
  ).steps.find(step => step.id === 'toolkit');

/**
 * @param {GpuPlan} plan
 * @returns {string[]}
 */
const ids = plan => plan.steps.map(step => step.id);

describe('vespiary install gpu', () => {
  describe('detection', () => {
    it('reads the distro family from os-release', () => {
      assert.deepEqual(parseOsRelease('ID=ubuntu\nID_LIKE=debian\n'), {
        id: 'ubuntu',
        family: 'debian',
      });
      assert.deepEqual(
        parseOsRelease('ID="rocky"\nID_LIKE="rhel centos fedora"\n'),
        { id: 'rocky', family: 'rhel' }
      );
      assert.deepEqual(parseOsRelease('ID=opensuse-tumbleweed\n'), {
        id: 'opensuse-tumbleweed',
        family: 'suse',
      });
      assert.deepEqual(parseOsRelease('ID=cachyos\nID_LIKE=arch\n'), {
        id: 'cachyos',
        family: 'arch',
      });
      assert.deepEqual(parseOsRelease('ID=nixos\n'), {
        id: 'nixos',
        family: null,
      });
      assert.deepEqual(parseOsRelease(null), { id: null, family: null });
    });

    it("picks GPUs out of lspci's devices", () => {
      const pci = parseLspci(LSPCI);
      assert.deepEqual(pci.nvidia, [
        '3D controller: NVIDIA Corporation TU104GL [Tesla T4] (rev a1)',
      ]);
      assert.equal(pci.amd.length, 1);
      assert.match(pci.amd[0] ?? '', /Navi 31/);
    });

    it('finds an NVIDIA GPU, its driver, the toolkit and rootless Docker', async t => {
      const temp = await tempDir();
      t.after(temp.cleanup);
      const bin = await fakeBin(temp.dir, {
        'nvidia-smi': 'echo "Tesla T4, 580.65"',
        'nvidia-ctk': 'echo "NVIDIA Container Toolkit CLI version 1.18.0"',
        lspci: `echo '${LSPCI}'`,
        docker: 'echo \'["name=seccomp,profile=builtin","name=rootless"]\'',
      });
      const host = await detectGpuHost({
        env: { PATH: bin },
        platform: 'linux',
        readText: async path =>
          path === '/etc/os-release'
            ? 'ID=debian\n'
            : '[nvidia-container-cli]\nno-cgroups = true\n',
        exists: async () => false,
      });
      assert.equal(host.vendor, 'nvidia');
      assert.equal(host.noCgroups, true);
      assert.deepEqual(host.gpus, ['Tesla T4']);
      assert.equal(host.driverLoaded, true);
      assert.equal(host.driverVersion, '580.65');
      assert.equal(host.toolkit, true);
      assert.deepEqual(host.docker, { installed: true, rootless: true });
      assert.deepEqual(host.distro, { id: 'debian', family: 'debian' });
    });

    it('finds an NVIDIA GPU without a driver from lspci, and no Docker', async t => {
      const temp = await tempDir();
      t.after(temp.cleanup);
      const bin = await fakeBin(temp.dir, {
        'nvidia-smi': 'exit 9',
        lspci: `echo '${LSPCI}'`,
      });
      const host = await detectGpuHost({
        env: { PATH: bin },
        platform: 'linux',
        readText: async () => null,
        exists: async () => false,
      });
      assert.equal(host.vendor, 'nvidia');
      assert.equal(host.driverLoaded, false);
      assert.equal(host.toolkit, false);
      assert.equal(host.noCgroups, false);
      assert.deepEqual(host.docker, { installed: false, rootless: null });
    });

    it('finds an AMD GPU by /dev/kfd and the groups that own its devices', async t => {
      const temp = await tempDir();
      t.after(temp.cleanup);
      const bin = await fakeBin(temp.dir, {
        getent:
          'case "$2" in 44) echo video:x:44: ;; 993) echo render:x:993: ;; *) exit 2 ;; esac',
        docker: 'exit 1',
      });
      const host = await detectGpuHost({
        env: { PATH: bin },
        platform: 'linux',
        readText: async () => null,
        exists: async path => path === '/dev/kfd',
        groupOf: async path => (path === '/dev/kfd' ? 993 : 44),
      });
      assert.equal(host.vendor, 'amd');
      assert.equal(host.driverLoaded, true);
      assert.deepEqual(host.deviceGroups, ['render', 'video']);
      assert.deepEqual(host.docker, { installed: true, rootless: null });
    });

    it('says Apple and looks no further on macOS', async () => {
      const host = await detectGpuHost({ env: {}, platform: 'darwin' });
      assert.equal(host.vendor, 'apple');
      const plan = planGpuInstall(host, target());
      assert.deepEqual(plan.steps, []);
      assert.match(
        plan.notes[0] ?? '',
        /Apple GPUs cannot be given to containers/
      );
    });
  });

  describe('plan', () => {
    it("installs the toolkit from NVIDIA's apt repository and configures rootful Docker", () => {
      const plan = planGpuInstall(nvidiaHost(), target());
      assert.deepEqual(ids(plan), [
        'toolkit-key',
        'toolkit-repo',
        'toolkit-update',
        'toolkit',
        'runtime',
        'restart',
      ]);
      const repo = plan.steps[1];
      assert.equal(
        repo?.file?.content,
        'deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.asc] https://nvidia.github.io/libnvidia-container/stable/deb/$(ARCH) /\n'
      );
      assert.deepEqual(plan.steps[4]?.argv, [
        'nvidia-ctk',
        'runtime',
        'configure',
        '--runtime=docker',
      ]);
      assert.deepEqual(plan.notes, []);
    });

    it('uses dnf, zypper or pacman on other distributions, and points elsewhere to the guide', () => {
      assert.deepEqual(pkg('rhel')?.argv, [
        'dnf',
        'install',
        '-y',
        'nvidia-container-toolkit',
      ]);
      assert.equal(pkg('suse')?.argv?.[0], 'zypper');
      assert.equal(pkg('arch')?.argv?.[0], 'pacman');
      assert.equal(pkg(null)?.as, 'manual');
    });

    it("configures a rootless Docker in its user's own config", () => {
      const plan = planGpuInstall(
        nvidiaHost({ toolkit: true }),
        target({ rootless: true, home: '/home/vespiary-agent' })
      );
      assert.deepEqual(ids(plan), ['no-cgroups', 'runtime', 'restart']);
      assert.equal(plan.steps[1]?.as, 'user');
      assert.match(
        plan.steps[1]?.argv?.at(-1) ?? '',
        /^--config=\/home\/vespiary-agent\/\.config\/docker\/daemon\.json$/
      );
    });

    it('installs the driver on Ubuntu, says how elsewhere, and asks for a reboot', () => {
      const ubuntu = planGpuInstall(
        nvidiaHost({ driverLoaded: false, toolkit: true }),
        target()
      );
      assert.deepEqual(ubuntu.steps[0]?.argv, ['ubuntu-drivers', 'install']);
      assert.match(ubuntu.notes[0] ?? '', /reboot/);
      const fedora = planGpuInstall(
        nvidiaHost({
          driverLoaded: false,
          distro: { id: 'fedora', family: 'rhel' },
        }),
        target()
      );
      assert.equal(fedora.steps[0]?.as, 'manual');
      assert.match(fedora.steps[0]?.text ?? '', /RPM Fusion/);
    });

    it('asks for Docker and the gpu label when they are missing', () => {
      const plan = planGpuInstall(
        nvidiaHost({
          driverLoaded: false,
          docker: { installed: false, rootless: null },
        }),
        target({ labels: [] })
      );
      assert.deepEqual(ids(plan), [
        'nvidia-driver',
        'toolkit-key',
        'toolkit-repo',
        'toolkit-update',
        'toolkit',
        'docker',
        'runtime',
        'restart',
      ]);
      assert.match(plan.notes.at(-1) ?? '', /add the gpu label/);
    });

    it('as root installs the driver and toolkit before stopping at a missing Docker', async () => {
      const plan = planGpuInstall(
        nvidiaHost({ docker: { installed: false, rootless: null } }),
        target()
      );
      const results = await applyGpuPlan(plan, {
        isRoot: true,
        env: {},
        write: async () => {},
        run: async () => ({ code: 0, stdout: '', stderr: '' }),
      });
      assert.deepEqual(
        results.map(result => `${result.id}:${result.status}`),
        [
          'toolkit-key:ran',
          'toolkit-repo:ran',
          'toolkit-update:ran',
          'toolkit:ran',
          'docker:manual',
          'runtime:pending',
          'restart:pending',
        ]
      );
    });

    it('leaves a configured runtime alone, so Docker is not restarted under running jobs', () => {
      const rootful = planGpuInstall(
        nvidiaHost({ toolkit: true }),
        target({ runtimeConfigured: true })
      );
      assert.deepEqual(rootful.steps, []);
      const rootless = planGpuInstall(
        nvidiaHost({ toolkit: true, noCgroups: true }),
        target({ rootless: true, runtimeConfigured: true })
      );
      assert.deepEqual(rootless.steps, []);
      const cgroupsOnly = planGpuInstall(
        nvidiaHost({ toolkit: true }),
        target({ rootless: true, runtimeConfigured: true })
      );
      assert.deepEqual(ids(cgroupsOnly), ['no-cgroups']);
    });

    it('reads whether daemon.json registers the nvidia runtime', async () => {
      assert.ok(hasNvidiaRuntime('{"runtimes":{"nvidia":{"path":"x"}}}'));
      assert.ok(!hasNvidiaRuntime('{"runtimes":{}}'));
      assert.ok(!hasNvidiaRuntime('{"runtimes":"nvidia"}'));
      assert.ok(!hasNvidiaRuntime('not json'));
      assert.ok(!hasNvidiaRuntime(null));
      /** @type {string[]} */
      const read = [];
      const me = userInfo();
      const fake = async (/** @type {string} */ path) => {
        read.push(path);
        return '{"runtimes":{"nvidia":{}}}';
      };
      const host = nvidiaHost();
      const rootful = await gpuTarget(host, {
        user: null,
        docker: 'rootful',
        labels: [],
        env: { PATH: '/usr/bin:/bin' },
        readText: fake,
      });
      assert.ok(rootful.runtimeConfigured);
      const rootless = await gpuTarget(host, {
        user: null,
        docker: 'rootless',
        labels: [],
        env: { PATH: '/usr/bin:/bin' },
        readText: fake,
      });
      assert.ok(rootless.runtimeConfigured);
      assert.deepEqual(read, [
        '/etc/docker/daemon.json',
        `${me.homedir}/.config/docker/daemon.json`,
      ]);
    });

    it("warns that the agent user's jobs cannot reach a rootful Docker", async () => {
      const warning = /cannot reach the system's rootful Docker/;
      const rootful = planGpuInstall(nvidiaHost(), target({ agentUser: true }));
      assert.ok(rootful.notes.some(note => warning.test(note)));
      const rootless = planGpuInstall(
        nvidiaHost(),
        target({ agentUser: true, rootless: true })
      );
      assert.ok(!rootless.notes.some(note => warning.test(note)));
      const other = planGpuInstall(nvidiaHost(), target());
      assert.ok(!other.notes.some(note => warning.test(note)));
      const me = userInfo();
      const self = await gpuTarget(nvidiaHost(), {
        user: null,
        docker: 'rootful',
        labels: [],
        agentUser: me.username,
        env: { PATH: '/usr/bin:/bin' },
        readText: async () => null,
      });
      assert.ok(self.agentUser, 'the target is the configured agent user');
    });

    it('downloads the zypper repository file, which a second run can repeat', () => {
      const plan = planGpuInstall(
        nvidiaHost({ distro: { id: 'opensuse-leap', family: 'suse' } }),
        target()
      );
      const repo = plan.steps.find(step => step.id === 'toolkit-repo');
      assert.deepEqual(repo?.argv?.slice(0, 1), ['curl']);
      assert.ok(
        repo?.argv?.includes('/etc/zypp/repos.d/nvidia-container-toolkit.repo')
      );
      assert.ok(
        plan.steps.every(step => !step.argv?.includes('addrepo')),
        'zypper addrepo fails when the repository exists'
      );
    });

    it('adds the user to the AMD device groups it lacks for rootless Docker only, or the driver first', () => {
      const amd = /** @type {Partial<GpuHost>} */ ({
        vendor: 'amd',
        deviceGroups: ['render', 'video'],
      });
      const rootful = planGpuInstall(
        nvidiaHost(amd),
        target({ userGroups: ['video'] })
      );
      assert.deepEqual(rootful.steps, [], 'rootful Docker opens the devices');
      assert.match(rootful.notes[0] ?? '', /stays out of their groups/);
      const plan = planGpuInstall(
        nvidiaHost(amd),
        target({ userGroups: ['video'], rootless: true })
      );
      assert.deepEqual(plan.steps[0]?.argv, [
        'usermod',
        '-aG',
        'render',
        'vespiary-agent',
      ]);
      const done = planGpuInstall(
        nvidiaHost(amd),
        target({ userGroups: ['video', 'render'], rootless: true })
      );
      assert.deepEqual(done.steps, []);
      const noDriver = planGpuInstall(
        nvidiaHost({ ...amd, driverLoaded: false }),
        target()
      );
      assert.equal(noDriver.steps[0]?.id, 'amd-driver');
    });

    it('has nothing to do without a GPU, or off Linux', () => {
      const none = planGpuInstall(nvidiaHost({ vendor: null }), target());
      assert.deepEqual(none.notes, ['no NVIDIA or AMD GPU found']);
      const windows = planGpuInstall(
        nvidiaHost({ platform: 'win32' }),
        target()
      );
      assert.match(windows.notes[0] ?? '', /WSL 2/);
    });
  });

  describe('apply', () => {
    it('never escalates: without root it runs nothing and prints every root step', async () => {
      const plan = planGpuInstall(nvidiaHost(), target());
      /** @type {string[][]} */
      const ran = [];
      const results = await applyGpuPlan(plan, {
        isRoot: false,
        env: {},
        run: async (command, args) => {
          ran.push([command, ...args]);
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(ran, []);
      assert.ok(results.every(result => result.status === 'pending'));
      assert.equal(
        results[0]?.command,
        'sudo curl -fsSL --proto =https -o /usr/share/keyrings/nvidia-container-toolkit-keyring.asc https://nvidia.github.io/libnvidia-container/gpgkey'
      );
      assert.equal(
        results[1]?.command,
        "printf '%s\\n' 'deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.asc] https://nvidia.github.io/libnvidia-container/stable/deb/$(ARCH) /' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list >/dev/null"
      );
      assert.equal(results.at(-1)?.command, 'sudo systemctl restart docker');
    });

    it("runs a user's own rootless steps and stops at the first root one", async () => {
      const plan = planGpuInstall(
        nvidiaHost({ toolkit: true }),
        target({ rootless: true, self: true, user: 'me', home: '/home/me' })
      );
      plan.steps.reverse();
      /** @type {string[][]} */
      const ran = [];
      const results = await applyGpuPlan(plan, {
        isRoot: false,
        env: { PATH: '/usr/bin' },
        run: async (command, args, options) => {
          ran.push([command, ...args]);
          assert.equal(options.env?.DEBIAN_FRONTEND, 'noninteractive');
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(
        results.map(result => result.status),
        ['ran', 'ran', 'pending']
      );
      assert.deepEqual(ran[0], ['systemctl', '--user', 'restart', 'docker']);
    });

    it("as root runs everything, another user's steps as that user, and stops at a failure", async () => {
      const plan = planGpuInstall(
        nvidiaHost(),
        target({ rootless: true, home: '/home/vespiary-agent' })
      );
      /** @type {string[][]} */
      const ran = [];
      /** @type {string[]} */
      const written = [];
      const results = await applyGpuPlan(plan, {
        isRoot: true,
        env: {},
        write: async path => {
          written.push(path);
        },
        run: async (command, args) => {
          ran.push([command, ...args]);
          const failed = command === 'systemctl';
          return failed
            ? { code: 1, stdout: '', stderr: 'Failed to connect to bus' }
            : { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(written, [
        '/etc/apt/sources.list.d/nvidia-container-toolkit.list',
      ]);
      assert.deepEqual(ran.at(-2), [
        'runuser',
        '-u',
        'vespiary-agent',
        '--',
        'nvidia-ctk',
        'runtime',
        'configure',
        '--runtime=docker',
        '--config=/home/vespiary-agent/.config/docker/daemon.json',
      ]);
      assert.deepEqual(ran.at(-1), [
        'systemctl',
        '--user',
        '-M',
        'vespiary-agent@',
        'restart',
        'docker',
      ]);
      const last = results.at(-1);
      assert.equal(last?.status, 'failed');
      assert.equal(last?.error, 'Failed to connect to bus');
    });

    it("prints another user's steps with sudo -u, and manual steps as they are", async () => {
      const plan = planGpuInstall(
        nvidiaHost({
          toolkit: true,
          driverLoaded: false,
          distro: { id: 'arch', family: 'arch' },
        }),
        target({ rootless: true, home: '/home/a' })
      );
      const context = { user: 'vespiary-agent', isRoot: false };
      const lines = plan.steps.map(step => stepCommand(step, context));
      assert.match(lines[0] ?? '', /^Arch: pacman -S nvidia-open/);
      assert.equal(
        lines[2],
        'sudo -u vespiary-agent nvidia-ctk runtime configure --runtime=docker --config=/home/a/.config/docker/daemon.json'
      );
      assert.equal(
        lines[3],
        'sudo systemctl --user -M vespiary-agent@ restart docker'
      );
      const results = await applyGpuPlan(plan, { isRoot: true, env: {} });
      assert.deepEqual(
        results.map(result => result.status),
        ['manual', 'pending', 'pending', 'pending'],
        'nothing runs after a step left to a human'
      );
    });

    it('prints what it found and what is left', () => {
      /** @type {string[]} */
      const lines = [];
      const out = /** @type {any} */ ({
        info: (/** @type {string} */ text) => lines.push(`i ${text}`),
        success: (/** @type {string} */ text) => lines.push(`s ${text}`),
        error: (/** @type {string} */ text) => lines.push(`e ${text}`),
        warn: (/** @type {string} */ text) => lines.push(`w ${text}`),
        line: (/** @type {string} */ text) => lines.push(`l ${text}`),
      });
      const plan = planGpuInstall(nvidiaHost({ toolkit: true }), target());
      printGpu(
        /** @type {any} */ ({ out }),
        {
          plan,
          results: [
            { id: 'runtime', status: 'ran', command: 'x' },
            { id: 'restart', status: 'failed', command: 'y', error: 'boom' },
          ],
        }
      );
      assert.deepEqual(lines, [
        'i GPU: nvidia: Tesla T4',
        'i driver loaded (580.65); ubuntu; Docker for vespiary-agent rootful',
        "s register NVIDIA's runtime with Docker",
        'e restart Docker: boom',
      ]);
    });
  });

  describe('command', () => {
    /** @type {Awaited<ReturnType<typeof tempDir>>} */
    let temp;
    /** @type {string} */
    let bin;

    before(async () => {
      temp = await tempDir();
      bin = await fakeBin(temp.dir, {
        'nvidia-smi': 'echo "Tesla T4, 580.65"',
        lspci: 'exit 1',
        docker: 'echo "[]"',
      });
    });
    after(() => temp.cleanup());

    it('prints the plan for this user with --print, never running it', async () => {
      const result = await cli(['install', 'gpu', '--print', '--json'], {
        env: { VESPIARY_HOME: temp.dir, PATH: bin },
      });
      assert.equal(result.code, 0, result.stderr);
      const data = result.json();
      assert.equal(data.plan.user, userInfo().username);
      assert.equal(data.plan.host.vendor, 'nvidia');
      const sudo = process.getuid?.() === 0 ? '' : 'sudo ';
      assert.ok(
        data.commands.includes(
          `${sudo}nvidia-ctk runtime configure --runtime=docker`
        ),
        data.commands.join('\n')
      );
    });

    it('rejects an unknown user', async () => {
      const result = await cli(
        ['install', 'gpu', '--print', '--user', 'no-such-user-here'],
        { env: { VESPIARY_HOME: temp.dir, PATH: `${bin}:${SYSTEM_PATH}` } }
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /no local user no-such-user-here/);
    });
  });
});
