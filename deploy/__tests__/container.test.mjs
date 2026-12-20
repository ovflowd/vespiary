import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { glob, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  renderAgentUnits,
  renderSocketUnit,
  renderUnit,
  socketListenStream,
} from '#cli/systemd.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';
import { renderSignerUnit } from '#security/signer-setup.mjs';
import { ROOT, directives, readText, readYaml } from '#test/repo.mjs';

/** @import { Server } from 'node:http' */

const run = promisify(execFile);
const DIGEST = /@sha256:[0-9a-f]{64}$/;

const dockerfile = await readText('Dockerfile');
const instructions = parseInstructions(dockerfile);

/**
 * Joins continued Dockerfile instructions before parsing their arguments.
 *
 * @param {string} content - Dockerfile text
 * @returns {string[]} Logical instructions
 */
function parseInstructions(content) {
  return content
    .replaceAll('\\\n', ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
}

const wildcards = new Map([
  ['**/', '(?:.*/)?'],
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
]);

/**
 * Docker applies each rule to a path and its ancestors, including dotfiles.
 *
 * @param {string} path - Source relative to the build context
 * @param {string[]} rules - Ignore rules in file order
 * @returns {boolean} Whether the source reaches the builder
 */
function inContext(path, rules) {
  let included = true;
  for (const rule of rules) {
    const negate = rule.startsWith('!');
    const pattern = rule.replaceAll(/^!?\/?|\/$/g, '');
    const expression = pattern.replaceAll(
      /\*\*\/|\*\*|\*|\?|[.\\^$+(){}[\]|]/g,
      token => wildcards.get(token) ?? `\\${token}`
    );
    if (new RegExp(`^${expression}(?:/|$)`).test(path)) {
      included = negate;
    }
  }
  return included;
}

/**
 * Extracts local sources, skipping stage copies and remote ADD inputs.
 *
 * @param {string} line - One logical Dockerfile instruction
 * @returns {string[]} Paths relative to the build context
 */
function localSources(line) {
  const match = /^(COPY|ADD)\s+((?:--\S+\s+)*)(.+)$/i.exec(line);
  if (!match || match[2]?.includes('--from=')) {
    return [];
  }
  const args = match[3] ?? '';
  /** @type {string[]} */
  const paths = args.startsWith('[') ? JSON.parse(args) : args.split(/\s+/);
  return paths
    .slice(0, -1)
    .filter(path => !/^(?:https?:\/\/|git@|git:\/\/)/i.test(path))
    .map(path => posix.normalize(path).replaceAll(/^\/|\/$/g, ''));
}

describe('Dockerfile', () => {
  it('pins every stage to the same base image by digest', () => {
    const froms = instructions.filter(line => line.startsWith('FROM '));
    assert.ok(froms.length >= 2);
    const images = froms.map(from => from.split(/\s+/)[1]);
    for (const image of images) {
      assert.match(
        String(image),
        /^node:\d+\.\d+\.\d+-trixie-slim@sha256:[0-9a-f]{64}$/
      );
    }
    assert.equal(new Set(images).size, 1, 'Dependabot moves every stage');
  });

  it('pulls no frontend image that Dependabot cannot pin', () => {
    assert.doesNotMatch(dockerfile, /^#\s*syntax\s*=/im);
  });

  it('runs as uid 10001 under tini with a health check and the data volume', () => {
    const users = instructions.filter(line => line.startsWith('USER '));
    assert.equal(users.at(-1), 'USER 10001:10001');
    assert.ok(instructions.some(line => line.startsWith('HEALTHCHECK ')));
    assert.ok(instructions.includes('VOLUME ["/var/lib/vespiary"]'));
    assert.ok(
      instructions.includes('ENTRYPOINT ["/usr/bin/tini", "--", "vespiary"]')
    );
    assert.match(dockerfile, /VESPIARY_HOME=\/var\/lib\/vespiary/);
    for (const pkg of [
      'tini',
      'tmux',
      'git',
      'openssh-client',
      'ca-certificates',
    ]) {
      assert.match(
        dockerfile,
        new RegExp(`apt-get install[^\\n]*\\b${pkg}\\b`),
        `${pkg} is not installed`
      );
    }
  });

  it('stops a baked-in Claude Code from updating itself through its managed settings', () => {
    // Agents get a filtered environment, so an ENV line would never reach Claude Code.
    const env = instructions.filter(line => line.startsWith('ENV '));
    assert.ok(env.every(line => !line.includes('DISABLE_AUTOUPDATER')));
    const written =
      /printf '(\{.*\})\\n' > \/etc\/claude-code\/managed-settings\.json/.exec(
        dockerfile
      );
    assert.ok(written, 'the agents stage writes no managed settings');
    const settings = JSON.parse(/** @type {string} */ (written[1]));
    assert.equal(settings.env.DISABLE_AUTOUPDATER, '1');
    assert.ok(
      instructions.includes(
        'COPY --from=agents /etc/claude-code /etc/claude-code'
      )
    );
  });

  it('installs production dependencies from the lockfile without install scripts', () => {
    assert.ok(
      instructions.some(line => /npm ci --omit=dev --ignore-scripts/.test(line))
    );
  });

  it('applies the last matching rule even below a re-included directory', () => {
    const rules = [
      '*',
      '!docs/',
      '!docs/file.md',
      'docs/*',
      '!docs/guide/',
      '**/__tests__',
    ];
    assert.equal(inContext('docs/file.md', rules), false);
    assert.equal(inContext('docs/guide/page.md', rules), true);
    assert.equal(inContext('docs/guide/__tests__/file.md', rules), false);
  });

  it('sends every file it copies through .dockerignore', async () => {
    const ignore = await readText('.dockerignore');
    const rules = ignore
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'));
    assert.equal(
      rules[0],
      '*',
      '.dockerignore must start by excluding everything'
    );
    const included = rules
      .filter(rule => rule.startsWith('!'))
      .map(rule => rule.slice(1).replace(/\/$/, ''));
    const files = ['Dockerfile'];
    for await (const file of glob(
      'deploy/**/{Dockerfile,Dockerfile.*,*.dockerfile}',
      { cwd: ROOT }
    )) {
      if (!file.endsWith('.dockerignore')) {
        files.push(file);
      }
    }
    for (const file of files) {
      const content = await readText(file);
      const sources = parseInstructions(content).flatMap(localSources);
      if (file === 'Dockerfile') {
        assert.ok(sources.length > 0);
      }
      for (const source of sources) {
        assert.ok(
          inContext(source, rules),
          `${file} copies ${source} but .dockerignore excludes it`
        );
        await stat(join(ROOT, source));
      }
    }
    for (const path of included) {
      assert.ok(!/(^|\/)(\.env|master\.key|test|\.git)$/.test(path), path);
    }
  });
});

/**
 * Runs the health check script.
 *
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<number>} Its exit code
 */
const check = async env => {
  try {
    await run(process.execPath, [join(ROOT, 'scripts', 'healthcheck.mjs')], {
      env,
      timeout: 10_000,
    });
    return 0;
  } catch (error) {
    return /** @type {{ code: number }} */ (error).code;
  }
};

describe('scripts/healthcheck.mjs', () => {
  /** @type {string} */
  let home;
  /** @type {Server} */
  let server;
  let status = 200;

  before(async () => {
    home = await mkdtemp(join(tmpdir(), 'vespiary-health-'));
    await mkdir(join(home, 'run'));
    server = createServer((request, response) => {
      response.writeHead(request.url === '/healthz' ? status : 404);
      response.end();
    });
    server.listen(join(home, 'run', 'vespiary.sock'));
    await once(server, 'listening');
  });

  after(async () => {
    await server[Symbol.asyncDispose]();
    await rm(home, { recursive: true, force: true });
  });

  it('passes when /healthz answers 200 on the socket', async () => {
    status = 200;
    const code = await check({ VESPIARY_HOME: home });
    assert.equal(code, 0);
  });

  it('fails when the daemon is unhealthy', async () => {
    status = 503;
    const code = await check({ VESPIARY_HOME: home });
    assert.equal(code, 1);
  });

  it('fails when there is no socket', async () => {
    const code = await check({
      VESPIARY_HOME: home,
      VESPIARY_SOCKET: 'run/missing.sock',
    });
    assert.equal(code, 1);
  });

  it('follows the socket that config.yaml sets, as the daemon does', async () => {
    status = 200;
    const other = join(home, 'other');
    await mkdir(other);
    const moved = await check({ VESPIARY_HOME: other });
    assert.equal(moved, 1);
    await writeFile(
      join(other, 'config.yaml'),
      `socket: ${join(home, 'run', 'vespiary.sock')}\n`
    );
    const code = await check({ VESPIARY_HOME: other });
    assert.equal(code, 0);
  });

  it('finds a relative VESPIARY_SOCKET under the home', async () => {
    status = 200;
    const code = await check({
      VESPIARY_HOME: home,
      VESPIARY_SOCKET: 'run/vespiary.sock',
    });
    assert.equal(code, 0);
  });
});

describe('compose', () => {
  const files = [
    'deploy/compose/compose.yaml',
    'deploy/compose/compose.cluster.yaml',
  ];

  for (const path of files) {
    describe(path, async () => {
      const compose = await readYaml(path);
      const services = Object.entries(compose.services);
      const nodes = services.filter(([, service]) =>
        /vespiary/.test(service.image)
      );

      it('publishes ports on loopback only', () => {
        for (const [name, service] of services) {
          for (const port of service.ports ?? []) {
            assert.match(String(port), /^127\.0\.0\.1:/, `${name}: ${port}`);
          }
        }
      });

      it('hardens every Vespiary container and keeps its data on a volume', () => {
        assert.ok(nodes.length > 0);
        for (const [name, service] of nodes) {
          assert.equal(service.read_only, true, name);
          assert.deepEqual(service.cap_drop, ['ALL'], name);
          assert.ok(
            service.security_opt.includes('no-new-privileges:true'),
            name
          );
          assert.ok(
            service.volumes.some((/** @type {string} */ volume) =>
              volume.endsWith(':/var/lib/vespiary')
            ),
            name
          );
          assert.ok(!service.privileged, name);
        }
      });

      it('pins third-party images by digest', () => {
        for (const [name, service] of services) {
          if (!/vespiary/.test(service.image)) {
            assert.match(service.image, DIGEST, name);
          }
        }
      });
    });
  }

  it('documents every variable the compose files read in .env.example', async () => {
    const example = await readText('deploy/compose/.env.example');
    const documented = new Set(
      [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1])
    );
    for (const path of [...files, 'deploy/compose/compose.build.yaml']) {
      const text = await readText(path);
      for (const [, name] of text.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) {
        assert.ok(
          documented.has(name),
          `${path} reads ${name}, which .env.example does not mention`
        );
      }
    }
  });

  it('builds an image with agent CLIs only under a local name that `docker compose pull` leaves alone', async () => {
    for (const path of files) {
      const compose = await readYaml(path);
      for (const [name, service] of Object.entries(compose.services)) {
        assert.equal(
          /** @type {any} */ (service).build,
          undefined,
          `${path}: ${name} builds under a published name`
        );
      }
    }
    const build = await readYaml('deploy/compose/compose.build.yaml');
    const service = build.services.vespiary;
    assert.equal(service.pull_policy, 'build');
    assert.doesNotMatch(
      service.image,
      /\//,
      'a local image name has no registry'
    );
    const example = await readText('deploy/compose/.env.example');
    assert.match(
      example,
      /^# COMPOSE_FILE=compose\.yaml:compose\.build\.yaml$/m
    );
  });

  it('runs every cluster node as a member with the shared master key', async () => {
    const compose = await readYaml('deploy/compose/compose.cluster.yaml');
    const nodes = Object.values(compose.services).filter(service =>
      /vespiary/.test(/** @type {any} */ (service).image)
    );
    assert.equal(nodes.length, 2);
    const names = new Set();
    for (const node of /** @type {any[]} */ (nodes)) {
      assert.equal(node.environment.VESPIARY_CLUSTER_MODE, 'member');
      assert.match(
        node.environment.VESPIARY_MASTER_KEY,
        /^\$\{VESPIARY_MASTER_KEY:\?/
      );
      assert.match(node.environment.VESPIARY_STORE_URL, /^postgres:\/\//);
      names.add(node.environment.VESPIARY_NODE_NAME);
    }
    assert.equal(names.size, 2, 'node names must differ');
  });

  it('pins one PostgreSQL image in both files, so one Dependabot pull request bumps it everywhere CI reads it', async () => {
    const compose = await readYaml('deploy/compose/compose.yaml');
    const cluster = await readYaml('deploy/compose/compose.cluster.yaml');
    assert.equal(
      cluster.services.postgres.image,
      compose.services.postgres.image
    );
  });
});

/**
 * Parses `Environment=` values into a map, quoted or not.
 *
 * @param {string[]} lines - The directive values
 * @returns {Map<string, string>} Variable name to value
 */
const environment = lines => {
  return new Map(
    lines
      .map(line => line.replace(/^"(.*)"$/, '$1'))
      .map(line => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ])
  );
};

describe('systemd units', () => {
  const units = {
    'deploy/systemd/vespiary.service': {
      target: 'multi-user.target',
      umask: '0007',
    },
    'deploy/systemd/vespiary-user.service': {
      target: 'default.target',
      umask: '0077',
    },
  };

  for (const [path, { target, umask }] of Object.entries(units)) {
    it(`${path} keeps jobs alive across restarts and never escalates`, async () => {
      const text = await readText(path);
      const unit = directives(text);
      assert.deepEqual(unit.get('KillMode'), ['process']);
      assert.match(unit.get('ExecStart')?.[0] ?? '', /\bvespiary daemon$/);
      assert.deepEqual(unit.get('UMask'), [umask]);
      assert.deepEqual(unit.get('WantedBy'), [target]);
      assert.doesNotMatch(text, /^\s*[^#\s].*\bsudo\b/m);
    });
  }

  it('restricts setuid and setgid bits for jobs only, since the daemon sets setgid on what it shares with them', async () => {
    const daemonText = await readText('deploy/systemd/vespiary.service');
    const agentText = await readText('deploy/systemd/vespiary-agent@.service');
    const daemon = directives(daemonText);
    const agent = directives(agentText);
    assert.equal(daemon.get('RestrictSUIDSGID'), undefined);
    assert.equal(agent.get('RestrictSUIDSGID'), undefined);
  });

  it('the system unit runs as the vespiary user with no new privileges', async () => {
    const text = await readText('deploy/systemd/vespiary.service');
    const unit = directives(text);
    assert.deepEqual(unit.get('User'), ['vespiary']);
    assert.deepEqual(unit.get('NoNewPrivileges'), ['yes']);
  });

  const cliUnits = {
    'deploy/systemd/vespiary.service': renderUnit({
      scope: 'system',
      home: '/var/lib/vespiary',
      user: 'vespiary',
      userHome: '/var/lib/vespiary',
      agentUser: 'vespiary-agent',
      nodePath: '/usr/local/bin/node',
      entry: '/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs',
      socket: true,
    }),
    'deploy/systemd/vespiary-user.service': renderUnit({
      scope: 'user',
      home: '/home/alice/.local/share/vespiary',
      userHome: '/home/alice',
      nodePath: '/usr/local/bin/node',
      entry: '/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs',
      socket: true,
    }),
  };

  for (const [path, text] of Object.entries(cliUnits)) {
    it(`${path} is the unit \`vespiary install service\` writes`, async () => {
      const installed = await readText(path);
      const unit = directives(installed);
      const cli = directives(text);
      const keys = new Set([...unit.keys(), ...cli.keys()]);
      for (const key of keys) {
        if (key === 'ExecStart' || key === 'Environment') {
          continue;
        }
        assert.deepEqual(unit.get(key), cli.get(key), key);
      }
      const env = environment(unit.get('Environment') ?? []);
      const cliEnv = environment(cli.get('Environment') ?? []);
      for (const name of env.keys()) {
        assert.ok(cliEnv.has(name), `${path} sets ${name}, the CLI does not`);
      }
      const dirs = (env.get('PATH') ?? '').split(':');
      const cliDirs = (cliEnv.get('PATH') ?? '')
        .replaceAll('/home/alice', '%h')
        .split(':');
      for (const dir of dirs) {
        assert.ok(
          cliDirs.includes(dir),
          `${dir} is not on the CLI unit's PATH`
        );
      }
    });
  }

  const agentUnits = renderAgentUnits({
    home: '/var/lib/vespiary',
    user: 'vespiary',
    group: 'vespiary',
    userHome: '/var/lib/vespiary',
    nodePath: '/usr/local/bin/node',
    entry: '/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs',
  });
  for (const [name, text] of Object.entries(agentUnits)) {
    it(`deploy/systemd/${name} is the unit \`vespiary install service --systemd-system\` writes`, async () => {
      const shippedText = await readText(`deploy/systemd/${name}`);
      const shipped = directives(shippedText);
      const cli = directives(text);
      for (const key of new Set([...shipped.keys(), ...cli.keys()])) {
        if (key === 'ExecStart' || key === 'Environment') {
          continue;
        }
        assert.deepEqual(cli.get(key), shipped.get(key), key);
      }
      const env = environment(shipped.get('Environment') ?? []);
      const cliEnv = environment(cli.get('Environment') ?? []);
      for (const [variable, value] of env) {
        if (variable === 'PATH') {
          continue;
        }
        assert.equal(cliEnv.get(variable), value, variable);
      }
      for (const dir of (env.get('PATH') ?? '').split(':')) {
        assert.ok(
          (cliEnv.get('PATH') ?? '').split(':').includes(dir),
          `${dir} is not on the CLI unit's PATH`
        );
      }
      if (name === 'vespiary-memory@.service') {
        assert.deepEqual(cli.get('ExecStart'), shipped.get('ExecStart'));
      } else if (shipped.has('ExecStart')) {
        assert.match(
          cli.get('ExecStart')?.[0] ?? '',
          /\bexec-wrapper --socket$/
        );
      }
    });
  }

  it('orders the user unit after nothing the user manager lacks', () => {
    const user = directives(cliUnits['deploy/systemd/vespiary-user.service']);
    assert.deepEqual(user.get('After'), ['vespiary.socket']);
    assert.equal(user.get('Wants'), undefined);
  });

  it('deploy/systemd/vespiary.socket is the unit `vespiary install service` writes for the default listen address', async () => {
    const shipped = await readText('deploy/systemd/vespiary.socket');
    const stream = socketListenStream({ host: '127.0.0.1', port: 7700 });
    assert.ok(stream);
    const cli = renderSocketUnit(stream);
    assert.deepEqual(directives(shipped), directives(cli));
  });

  for (const path of [
    'deploy/systemd/vespiary.service',
    'deploy/systemd/vespiary-user.service',
  ]) {
    it(`${path} starts behind vespiary.socket`, async () => {
      const text = await readText(path);
      const unit = directives(text);
      assert.deepEqual(unit.get('Requires'), ['vespiary.socket']);
      assert.ok(unit.get('After')?.includes('vespiary.socket'));
    });
  }

  it('the signer unit matches what the signer code renders', async () => {
    const text = await readText('deploy/systemd/vespiary-signer.service');
    const unit = directives(text);
    const rendered = directives(renderSignerUnit({ group: 'vespiary' }));
    for (const key of rendered.keys()) {
      if (key === 'ExecStart') {
        continue;
      }
      assert.deepEqual(unit.get(key), rendered.get(key), key);
    }
    const exec = unit.get('ExecStart')?.[0] ?? '';
    assert.match(exec, /\bvespiary signer serve\b/);
    assert.ok(exec.includes(`--socket ${SIGNER_DEFAULTS.socket}`));
    assert.ok(exec.includes(`--key ${SIGNER_DEFAULTS.keyDir}/key`));
  });
});

describe('scripts', () => {
  it('are executable', async () => {
    for (const path of ['scripts/install.sh', 'scripts/healthcheck.mjs']) {
      const info = await stat(join(ROOT, path));
      assert.ok(info.mode & 0o111, `${path} is not executable`);
    }
  });
});
