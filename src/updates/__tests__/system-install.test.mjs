import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { SYSTEM_UPDATE_FILES, SYSTEM_UPDATE_UNIT } from '../constants.mjs';
import { HELPER_PROTOCOL } from '../system-helper.mjs';
import {
  applySystemUpdatesInstall,
  planSystemUpdatesInstall,
  readHelperSources,
  removeSystemUpdates,
  renderSystemUpdatePolkitRule,
  renderSystemUpdateUnit,
} from '../system-install.mjs';

const OPTIONS = {
  user: 'vespiary',
  uid: 998,
  home: '/var/lib/vespiary',
  node: '/opt/node-v26.14.0-linux-x64/bin/node',
  nodeLink: '/usr/local/bin/node',
  sources: {
    helper: '// the helper\n',
    helperNode: '// its Node.js update\n',
    helperRequest: '// request\n',
    packageRelease: '// package\n',
    helperRelease: '// its downloads\n',
    provenance: '// its proof\n',
    keyring: '-----BEGIN PGP PUBLIC KEY BLOCK-----\n',
  },
};

/**
 * Evaluates the polkit rule as polkitd would, for one action.
 *
 * @param {string} rule - The rule's text
 * @param {{ id?: string, unit?: string, verb?: string, user?: string }}
 * action - The action, its unit and verb, and who asks
 * @returns {string} `yes` or `not handled`
 */
const decide = (rule, action) => {
  /** @type {any} */
  let check = null;
  const polkit = {
    Result: { YES: 'yes', NOT_HANDLED: 'not handled' },
    addRule: (/** @type {any} */ fn) => {
      check = fn;
    },
  };

  runInNewContext(rule, { polkit });

  const details = /** @type {Record<string, string>} */ ({
    unit: action.unit ?? SYSTEM_UPDATE_UNIT,
    verb: action.verb ?? 'start',
  });

  return check(
    {
      id: action.id ?? 'org.freedesktop.systemd1.manage-units',
      lookup: (/** @type {string} */ key) => details[key],
    },
    { user: action.user ?? 'vespiary' }
  );
};

describe('system update install', () => {
  it('lets only the daemon’s user start only the helper’s unit', () => {
    const rule = renderSystemUpdatePolkitRule('vespiary');

    assert.equal(decide(rule, {}), 'yes');
    for (const verb of ['stop', 'restart', 'enable', 'reload', 'kill']) {
      assert.equal(decide(rule, { verb }), 'not handled', verb);
    }
    for (const unit of [
      'vespiary.service',
      'ssh.service',
      'vespiary-system-update@x.service',
      `${SYSTEM_UPDATE_UNIT}.d`,
      '',
    ]) {
      assert.equal(decide(rule, { unit }), 'not handled', unit);
    }
    for (const user of ['root', 'vespiary-agent', 'vespiary2', '']) {
      assert.equal(decide(rule, { user }), 'not handled', user);
    }
    assert.equal(
      decide(rule, { id: 'org.freedesktop.systemd1.manage-unit-files' }),
      'not handled'
    );
  });

  it('runs the root-owned copy of the helper with its config, never enabled', () => {
    const unit = renderSystemUpdateUnit('/usr/bin/node');

    assert.match(
      unit,
      /^ExecStart=\/usr\/bin\/node \/usr\/local\/libexec\/vespiary\/system-update\.mjs \/etc\/vespiary\/system-update\.json$/m
    );
    assert.match(unit, /^Type=oneshot$/m);
    assert.match(unit, /^TimeoutStartSec=35min$/m);
    assert.doesNotMatch(unit, /\[Install\]/);
  });

  it('refuses options that would put something odd into root’s files', () => {
    assert.throws(
      () => planSystemUpdatesInstall({ ...OPTIONS, user: 'a"; x' }),
      /not a user name/
    );
    assert.throws(
      () => planSystemUpdatesInstall({ ...OPTIONS, uid: 0 }),
      /other than root/
    );
    assert.throws(
      () => planSystemUpdatesInstall({ ...OPTIONS, home: 'var/lib' }),
      /plain absolute path/
    );
    assert.throws(
      () => planSystemUpdatesInstall({ ...OPTIONS, node: '/usr/bin/node x' }),
      /plain absolute path/
    );
    assert.throws(
      () => planSystemUpdatesInstall({ ...OPTIONS, nodeLink: 'node' }),
      /plain absolute path/
    );
  });

  it('copies the helper and its modules as they are, which import only Node.js and each other', async () => {
    const sources = await readHelperSources();
    const copied = new Set(
      [
        SYSTEM_UPDATE_FILES.helperRequest,
        SYSTEM_UPDATE_FILES.packageRelease,
        SYSTEM_UPDATE_FILES.helperNode,
        SYSTEM_UPDATE_FILES.helperRelease,
        SYSTEM_UPDATE_FILES.provenance,
      ].map(path => `./${path.split('/').at(-1)}`)
    );

    for (const key of /** @type {const} */ ([
      'helper',
      'helperNode',
      'helperRequest',
      'packageRelease',
      'helperRelease',
      'provenance',
    ])) {
      const specifiers = [
        ...sources[key].matchAll(
          /^(?:import|export) [\s\S]*? from '([^']+)';$/gm
        ),
      ].map(match => match[1] ?? '');

      assert.ok(specifiers.length > 0, key);
      for (const specifier of specifiers) {
        assert.ok(
          specifier.startsWith('node:') || copied.has(specifier),
          `${key} imports ${specifier}`
        );
      }
    }
    assert.match(sources.keyring, /BEGIN PGP PUBLIC KEY BLOCK/);
  });

  describe('in a temporary root', () => {
    /** @type {string} */
    let root;
    /** @type {string[][]} */
    const ran = [];
    const options = {
      env: {},
      run: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args
      ) => {
        ran.push([command, ...args]);

        return { code: 0, stdout: '', stderr: '' };
      },
    };

    before(async () => {
      root = await mkdtemp(join(tmpdir(), 'vespiary-install-'));
    });

    after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('writes the helper, its config, unit and rule, and reloads systemd', async () => {
      await mkdir(join(root, 'etc/vespiary'), { recursive: true, mode: 0o750 });

      const plan = planSystemUpdatesInstall(OPTIONS);
      await applySystemUpdatesInstall(plan, { ...options, root });

      const config = await readFile(
        join(root, SYSTEM_UPDATE_FILES.config),
        'utf8'
      );
      assert.deepEqual(JSON.parse(config), {
        version: HELPER_PROTOCOL,
        user: 'vespiary',
        uid: 998,
        request: '/var/lib/vespiary/system-update/request.json',
        result: SYSTEM_UPDATE_FILES.result,
        node: '/usr/local/bin/node',
        keyring: SYSTEM_UPDATE_FILES.keyring,
      });
      for (const key of /** @type {const} */ ([
        'helper',
        'helperNode',
        'helperRequest',
        'packageRelease',
        'helperRelease',
        'provenance',
        'keyring',
      ])) {
        const copy = await readFile(
          join(root, SYSTEM_UPDATE_FILES[key]),
          'utf8'
        );
        assert.equal(copy, OPTIONS.sources[key], key);
      }
      const rule = await readFile(
        join(root, SYSTEM_UPDATE_FILES.polkit),
        'utf8'
      );
      assert.equal(rule, renderSystemUpdatePolkitRule('vespiary'));
      const unit = await readFile(join(root, SYSTEM_UPDATE_FILES.unit), 'utf8');
      assert.equal(
        unit,
        renderSystemUpdateUnit(OPTIONS.nodeLink),
        'the helper runs through the link, on the release it last switched to'
      );

      for (const file of Object.values(plan.files)) {
        const info = await stat(join(root, file.path));
        assert.equal(info.mode & 0o777, 0o644, file.path);
      }
      const results = await stat(join(root, SYSTEM_UPDATE_FILES.resultDir));
      assert.equal(results.mode & 0o777, 0o755);
      const shared = await stat(join(root, 'etc/vespiary'));
      assert.equal(
        shared.mode & 0o777,
        0o750,
        'a shared folder keeps its mode'
      );
      assert.deepEqual(ran, [['systemctl', 'daemon-reload']]);

      await applySystemUpdatesInstall(plan, { ...options, root });
      const again = await readFile(
        join(root, SYSTEM_UPDATE_FILES.unit),
        'utf8'
      );
      assert.equal(again, unit, 'installing again replaces the files');
    });

    it('keeps the unit it replaces until the new one is written', async () => {
      const plan = planSystemUpdatesInstall(OPTIONS);
      const unit = join(root, SYSTEM_UPDATE_FILES.unit);
      const files = plan.files.map(file =>
        file.path === SYSTEM_UPDATE_FILES.unit
          ? { ...file, content: /** @type {any} */ (null) }
          : file
      );

      await assert.rejects(
        applySystemUpdatesInstall({ ...plan, files }, { ...options, root }),
        { code: 'ERR_INVALID_ARG_TYPE' }
      );
      const text = await readFile(unit, 'utf8');
      assert.equal(text, renderSystemUpdateUnit(OPTIONS.nodeLink));
    });

    it('keeps the unit’s name taken until polkit has forgotten the rule', async () => {
      const unit = join(root, SYSTEM_UPDATE_FILES.unit);
      const rule = join(root, SYSTEM_UPDATE_FILES.polkit);
      /** @type {[string, string | null, boolean][]} */
      const states = [];
      const run = async (
        /** @type {string} */ command,
        /** @type {string[]} */ args
      ) => {
        const text = existsSync(unit) ? readFileSync(unit, 'utf8') : null;
        states.push([[command, ...args].join(' '), text, existsSync(rule)]);

        return { code: 1, stdout: '', stderr: 'no polkit' };
      };

      await assert.rejects(
        removeSystemUpdates({ env: {}, root, run }),
        /try-restart polkit\.service: no polkit/
      );
      assert.deepEqual(states, [
        ['systemctl try-restart polkit.service', '', false],
      ]);
      assert.ok(existsSync(unit), 'masked until it is removed again');
      await applySystemUpdatesInstall(planSystemUpdatesInstall(OPTIONS), {
        ...options,
        root,
      });
    });

    it('removes every file it wrote, and keeps what others share', async () => {
      await writeFile(join(root, SYSTEM_UPDATE_FILES.result), '{}');
      await writeFile(join(root, 'etc/vespiary/runners.json'), '{}');
      ran.length = 0;

      await removeSystemUpdates({ ...options, root });

      for (const path of [
        SYSTEM_UPDATE_FILES.unit,
        SYSTEM_UPDATE_FILES.polkit,
        SYSTEM_UPDATE_FILES.config,
        SYSTEM_UPDATE_FILES.helper,
        SYSTEM_UPDATE_FILES.helperRequest,
        SYSTEM_UPDATE_FILES.packageRelease,
        SYSTEM_UPDATE_FILES.helperNode,
        SYSTEM_UPDATE_FILES.helperRelease,
        SYSTEM_UPDATE_FILES.provenance,
        SYSTEM_UPDATE_FILES.keyring,
        SYSTEM_UPDATE_FILES.resultDir,
        '/usr/local/libexec/vespiary',
      ]) {
        await assert.rejects(stat(join(root, path)), { code: 'ENOENT' }, path);
      }
      const kept = await readFile(
        join(root, 'etc/vespiary/runners.json'),
        'utf8'
      );
      assert.equal(kept, '{}');
      assert.deepEqual(ran, [
        ['systemctl', 'try-restart', 'polkit.service'],
        ['systemctl', 'daemon-reload'],
      ]);

      await removeSystemUpdates({ ...options, root });
    });

    it('fails when systemd cannot reload', async () => {
      const plan = planSystemUpdatesInstall(OPTIONS);

      await assert.rejects(
        applySystemUpdatesInstall(plan, {
          root,
          env: {},
          run: async () => ({ code: 1, stdout: '', stderr: 'no bus' }),
        }),
        /systemctl daemon-reload: no bus/
      );
    });
  });
});
