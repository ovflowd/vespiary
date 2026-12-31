import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  glob,
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseEnv, promisify } from 'node:util';

import {
  renderAgentUnits,
  renderSocketUnit,
  renderUnit,
  socketListenStream,
} from '#cli/systemd.mjs';
import { commandAvailable } from '#scripts/__tests__/command-available.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';
import { renderSignerUnit } from '#security/signer-setup.mjs';
import { ROOT, directives, readText, readYaml } from '#test/repo.mjs';
import { socketRoot } from '#test/socket.mjs';
import { composeUpdateCommand } from '#updates/system.mjs';

/** @import { Server } from 'node:http' */

const run = promisify(execFile);
const DIGEST = /@sha256:[0-9a-f]{64}$/;

const REVIEW_SECCOMP_PROFILE = 'deploy/coder/docker/vespiary-seccomp.json';

it('resolves the seccomp profile for native and Rancher Desktop nerdctl', async t => {
  await using temp = await mkdtempDisposable(
    join(tmpdir(), 'nerdctl-profile-')
  );
  const profile = await readText(REVIEW_SECCOMP_PROFILE);
  const customProfile = join(temp.path, 'custom seccomp.json');
  await writeFile(customProfile, profile);
  await writeFile(
    join(temp.path, 'nerdctl'),
    '#!/bin/sh\nprintf "%s\\n" "$VESPIARY_SECCOMP_PROFILE" "$@"\n',
    { mode: 0o700 }
  );
  const example = await readText('deploy/compose/.env.example');
  const assignment = /^# (VESPIARY_SECCOMP_PROFILE=.*)$/m.exec(example)?.[1];
  assert.ok(assignment);
  // Rancher Desktop drops the shell override before Compose reads its env file.
  const vmEnv = parseEnv(assignment.replace('/Users/alex/vespiary', ROOT));

  for (const [file, ...services] of [
    ['deploy/compose/compose.yaml', 'vespiary'],
    ['deploy/compose/compose.cluster.yaml', 'node-a', 'node-b'],
  ]) {
    assert.ok(file);
    await t.test(file, async () => {
      const { services: config } = await readYaml(file);
      for (const name of services) {
        assert.ok(
          config[name].security_opt.includes(
            'apparmor=${VESPIARY_APPARMOR_PROFILE:-vespiary-container}'
          )
        );
        const setting = config[name].security_opt.find(
          (/** @type {string} */ opt) => opt.startsWith('seccomp=')
        );
        const defaultPath = relative(dirname(file), REVIEW_SECCOMP_PROFILE);
        assert.equal(
          setting,
          `seccomp=\${VESPIARY_SECCOMP_PROFILE:-${defaultPath}}`
        );
        const profilePath = vmEnv.VESPIARY_SECCOMP_PROFILE || defaultPath;
        assert.equal(profilePath, join(ROOT, REVIEW_SECCOMP_PROFILE));
        const loaded = await readFile(profilePath, 'utf8');
        assert.equal(loaded, profile);
      }

      const args = ['-f', file, 'up', '-d'];
      for (const override of [
        '',
        relative(ROOT, customProfile),
        customProfile,
      ]) {
        const { stdout } = await run(
          join(ROOT, 'deploy/compose/nerdctl-compose.sh'),
          args,
          {
            cwd: ROOT,
            env: {
              PATH: `${temp.path}:${process.env.PATH}`,
              VESPIARY_SECCOMP_PROFILE: override,
            },
            timeout: 5000,
          }
        );
        const [path = '', ...command] = stdout.trimEnd().split('\n');
        assert.deepEqual(command, ['compose', ...args]);
        assert.ok(isAbsolute(path));
        assert.equal(
          resolve(path),
          override ? customProfile : join(ROOT, REVIEW_SECCOMP_PROFILE)
        );
        const loaded = await readFile(path, 'utf8');
        assert.equal(loaded, profile);
      }
    });
  }
});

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
    home = await mkdtemp(join(socketRoot, 'vespiary-health-'));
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

/**
 * Copies the shipped Compose files and adds an operator override.
 * @param {string} dir - The disposable deployment directory
 * @param {string} env - Contents of its .env
 */
const writeDeployment = async (dir, env) => {
  for (const name of [
    'compose.yaml',
    'compose.build.yaml',
    'compose.cluster.yaml',
  ]) {
    const file = await readText(`deploy/compose/${name}`);
    await writeFile(join(dir, name), file);
  }
  await writeFile(
    join(dir, 'production.yaml'),
    [
      'services:',
      '  node-a:',
      '    environment:',
      '      VESPIARY_STORE_URL: postgres://operator@production/vespiary',
    ].join('\n')
  );
  await writeFile(join(dir, '.env'), env);
};

describe('compose', async () => {
  const files = [
    'deploy/compose/compose.yaml',
    'deploy/compose/compose.cluster.yaml',
  ];

  // Always ahead of the release the shipped example pins.
  const version = '99.0.0';
  const image = `ghcr.io/ovflowd/vespiary:${version}`;
  const dotenvExample = await readText('deploy/compose/.env.example');
  const original = parseEnv(dotenvExample);
  const composeEnv = {
    PATH: process.env.PATH,
    TMPDIR: tmpdir(),
    POSTGRES_PASSWORD: 'test',
    VESPIARY_MASTER_KEY: 'test',
  };
  const hasCompose = await commandAvailable(() =>
    run('docker', ['compose', 'version'], { env: composeEnv })
  );
  // Config rendering runs entirely client-side. Capture the effective model
  // at pull and up without ever reaching the Docker engine.
  const capture = String.raw`docker() {
    case "$*" in
      "compose stop"|"compose -f "*" stop") return 0 ;;
      "compose pull"|"compose up -d") set -- compose config --format json ;;
      "compose -f "*" pull"|"compose -f "*" up -d") set -- compose -f "$3" config --format json ;;
      "compose -f - config --resolve-image-digests --format json")
        [ "$VESPIARY_IMAGE" = "$TEST_RELEASE_IMAGE" ] || return 2
        [ -n "$TEST_RELEASE_DIGEST" ] || return 1
        VESPIARY_IMAGE="$VESPIARY_IMAGE@$TEST_RELEASE_DIGEST" command docker compose -f - config --format json
        return ;;
      "compose config --format json"|"compose -f "*" config --format json"|"compose -f - config --images")
        if [ "$TEST_IGNORE_SAVED_PIN" = 1 ] && [ -z "$VESPIARY_IMAGE" ]; then
          VESPIARY_IMAGE="$TEST_OLD_IMAGE" command docker "$@"
        else
          command docker "$@"
        fi
        return ;;
      *) return 2 ;;
    esac
    command docker "$@" && printf '\n'
  }`;

  it(
    'requires an effective persisted Compose pin before pulling',
    { skip: !hasCompose },
    async t => {
      const cases = [
        {
          name: 'alternate env file',
          env: { COMPOSE_ENV_FILES: 'production.env' },
        },
        {
          name: 'multiple env files',
          env: { COMPOSE_ENV_FILES: '.env,production.env' },
        },
        {
          name: 'disabled env file',
          env: { COMPOSE_DISABLE_ENV_FILE: 'true' },
        },
        {
          name: 'disabled env file for a cluster',
          file: 'compose.cluster.yaml',
          env: { COMPOSE_DISABLE_ENV_FILE: '1' },
        },
        {
          name: 'saved pin fails verification',
          env: { TEST_IGNORE_SAVED_PIN: '1' },
          writes: true,
        },
      ];
      for (const { name, env, file, writes } of cases) {
        await t.test(name, async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          await writeDeployment(temp.path, dotenvExample);
          await writeFile(join(temp.path, 'production.env'), dotenvExample);
          await assert.rejects(
            run(
              'sh',
              ['-c', `${capture}\n${composeUpdateCommand(version, file)}`],
              {
                cwd: temp.path,
                env: {
                  ...composeEnv,
                  ...env,
                  TEST_OLD_IMAGE: original.VESPIARY_IMAGE,
                },
              }
            ),
            { code: 1, stderr: /Could not persist the release pin/, stdout: '' }
          );
          const saved = await readFile(join(temp.path, '.env'), 'utf8');
          const alternate = await readFile(
            join(temp.path, 'production.env'),
            'utf8'
          );
          assert.equal(
            saved,
            writes
              ? `${dotenvExample}\nVESPIARY_IMAGE=${image}\n`
              : dotenvExample
          );
          assert.equal(alternate, dotenvExample);
        });
      }
    }
  );

  it(
    'accepts explicit Compose env paths that resolve to the deployment .env',
    { skip: !hasCompose },
    async t => {
      for (const path of ['.env', './.env', 'absolute']) {
        await t.test(path, async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          await writeDeployment(temp.path, dotenvExample);
          const dotenv = join(temp.path, '.env');
          const { stdout } = await run(
            'sh',
            ['-c', `${capture}\n${composeUpdateCommand(version)}`],
            {
              cwd: temp.path,
              env: {
                ...composeEnv,
                COMPOSE_ENV_FILES: path === 'absolute' ? dotenv : path,
              },
            }
          );
          const models = stdout.trim().split(/\n(?=\{)/);
          assert.equal(models.length, 2);
          for (const model of models) {
            assert.equal(JSON.parse(model).services.vespiary.image, image);
          }
          const saved = await readFile(dotenv, 'utf8');
          assert.equal(saved, `${dotenvExample}\nVESPIARY_IMAGE=${image}\n`);
        });
      }
    }
  );

  it(
    'preserves custom Compose images and shows rebuild instructions',
    { skip: !hasCompose },
    async t => {
      for (const [name, extra, shellImage, file, override] of [
        ['local image in .env', 'VESPIARY_IMAGE=vespiary:local', undefined],
        ['exported custom image', '', 'registry.example/derived:production'],
        [
          'Compose build override',
          'COMPOSE_FILE=compose.yaml:compose.build.yaml',
          undefined,
        ],
        [
          'local image with a stock init dependency',
          'VESPIARY_IMAGE=vespiary:local\nCOMPOSE_FILE=compose.yaml:override.yaml',
          undefined,
          undefined,
          `services:
  vespiary:
    depends_on: [init]
  init:
    image: ${original.VESPIARY_IMAGE}
`,
        ],
        [
          'cluster member with a stock init dependency',
          'COMPOSE_FILE=compose.cluster.yaml:override.yaml',
          undefined,
          'compose.cluster.yaml',
          `services:
  node-b:
    image: vespiary:local
    depends_on: [init]
  init:
    image: ${image}
`,
        ],
        [
          'stock image name with a build definition',
          'COMPOSE_FILE=compose.yaml:override.yaml',
          undefined,
          undefined,
          'services: { vespiary: { build: "." } }',
        ],
      ]) {
        await t.test(name ?? '', async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          const dotenv = `${dotenvExample.trimEnd()}\n${extra}`;
          await writeDeployment(temp.path, dotenv);
          if (override) {
            await writeFile(join(temp.path, 'override.yaml'), override);
          }
          await assert.rejects(
            run(
              'sh',
              ['-c', `${capture}\n${composeUpdateCommand(version, file)}`],
              {
                cwd: temp.path,
                env: { ...composeEnv, VESPIARY_IMAGE: shellImage },
              }
            ),
            { code: 1, stderr: /rebuild it with your existing tag/, stdout: '' }
          );
          const saved = await readFile(join(temp.path, '.env'), 'utf8');
          assert.equal(saved, dotenv);
        });
      }
    }
  );

  it(
    'protects Compose digest pins from shell overrides',
    { skip: !hasCompose },
    async t => {
      const repository = 'ghcr.io/ovflowd/vespiary';
      const digest = `sha256:${'b'.repeat(64)}`;
      for (const file of [undefined, 'compose.cluster.yaml']) {
        await t.test(file ?? 'single node', async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          const dotenv = `${dotenvExample}\nVESPIARY_IMAGE=${repository}@sha256:${'a'.repeat(64)}\n`;
          await writeDeployment(temp.path, dotenv);
          const options = {
            cwd: temp.path,
            env: {
              ...composeEnv,
              VESPIARY_IMAGE: original.VESPIARY_IMAGE,
              TEST_RELEASE_IMAGE: image,
              TEST_RELEASE_DIGEST: digest,
            },
          };
          const script = composeUpdateCommand(version, file);
          await assert.rejects(
            run('sh', ['-c', `${capture}\n${script}`], options),
            { code: 1, stderr: /unset VESPIARY_IMAGE/, stdout: '' }
          );
          const saved = await readFile(join(temp.path, '.env'), 'utf8');
          assert.equal(saved, dotenv);
          const compose = file ? `docker compose -f ${file}` : 'docker compose';
          const { stdout } = await run(
            'sh',
            [
              '-c',
              `${capture}\nunset VESPIARY_IMAGE\n${script} >/dev/null || exit 1\ncommand ${compose} config --images`,
            ],
            options
          );
          assert.deepEqual(
            stdout
              .trim()
              .split('\n')
              .filter(line => line.startsWith(repository)),
            Array(file ? 2 : 1).fill(`${repository}@${digest}`)
          );
        });
      }
    }
  );

  it(
    'updates official Compose digest pins to the release digest',
    { skip: !hasCompose },
    async t => {
      const repository = 'ghcr.io/ovflowd/vespiary';
      const oldDigest = `sha256:${'a'.repeat(64)}`;
      const newDigest = `sha256:${'b'.repeat(64)}`;
      const cases = [
        { name: 'digest only', oldImage: `${repository}@${oldDigest}` },
        {
          name: 'tag and digest in a cluster',
          oldImage: `${original.VESPIARY_IMAGE}@${oldDigest}`,
          file: 'compose.cluster.yaml',
        },
        {
          name: 'release digest lookup fails',
          oldImage: `${repository}@${oldDigest}`,
          fails: true,
        },
      ];
      for (const { name, oldImage, file, fails } of cases) {
        await t.test(name, async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          const dotenv = `${dotenvExample.trimEnd()}\nVESPIARY_IMAGE=${oldImage}\n`;
          await writeDeployment(temp.path, dotenv);
          const update = run(
            'sh',
            ['-c', `${capture}\n${composeUpdateCommand(version, file)}`],
            {
              cwd: temp.path,
              env: {
                ...composeEnv,
                TEST_RELEASE_IMAGE: image,
                TEST_RELEASE_DIGEST: fails ? '' : newDigest,
              },
            }
          );
          const envPath = join(temp.path, '.env');
          if (fails) {
            await assert.rejects(update, {
              code: 1,
              stderr: /Could not resolve the release digest/,
              stdout: '',
            });
            const saved = await readFile(envPath, 'utf8');
            assert.equal(saved, dotenv);
            return;
          }

          const { stdout } = await update;
          const models = stdout.trim().split(/\n(?=\{)/);
          const pin = `${repository}@${newDigest}`;
          assert.equal(models.length, 2);
          for (const model of models) {
            const { services } = JSON.parse(model);
            for (const service of file ? ['node-a', 'node-b'] : ['vespiary']) {
              assert.equal(services[service].image, pin);
            }
          }
          const saved = await readFile(envPath, 'utf8');
          assert.equal(saved, `${dotenv}\nVESPIARY_IMAGE=${pin}\n`);
        });
      }
    }
  );

  it(
    'honors Compose file selection while persisting the release pin',
    { skip: !hasCompose },
    async t => {
      const cluster = 'compose.cluster.yaml';
      const overrides = `${cluster}:production.yaml`;
      for (const [name, file, dotenvFiles, shellFiles, service, store] of [
        [
          'single-node default',
          undefined,
          '',
          undefined,
          'vespiary',
          undefined,
        ],
        [
          'cluster fallback',
          cluster,
          '',
          undefined,
          'node-a',
          'postgres://vespiary:test@postgres:5432/vespiary?sslmode=disable',
        ],
        [
          'cluster overrides from .env',
          cluster,
          `COMPOSE_FILE=${overrides}`,
          undefined,
          'node-a',
          'postgres://operator@production/vespiary',
        ],
        [
          'cluster overrides from shell',
          cluster,
          'COMPOSE_FILE=missing.yaml',
          overrides,
          'node-a',
          'postgres://operator@production/vespiary',
        ],
      ]) {
        await t.test(name ?? '', async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'vespiary-compose-')
          );
          const dotenv = [dotenvExample.trimEnd(), dotenvFiles]
            .filter(Boolean)
            .join('\n');
          await writeDeployment(temp.path, dotenv);
          const { stdout } = await run(
            'sh',
            ['-c', `${capture}\n${composeUpdateCommand(version, file)}`],
            {
              cwd: temp.path,
              env: { ...composeEnv, COMPOSE_FILE: shellFiles },
            }
          );
          // The wrapper prints the model for pull and again for up.
          const models = stdout.trim().split(/\n(?=\{)/);
          assert.equal(models.length, 2);
          for (const model of models) {
            const selected = JSON.parse(model).services[String(service)];
            assert.equal(selected.image, image);
            if (store) {
              assert.equal(selected.environment.VESPIARY_STORE_URL, store);
            }
          }
          const updated = await readFile(join(temp.path, '.env'), 'utf8');
          assert.equal(updated, `${dotenv}\nVESPIARY_IMAGE=${image}\n`);
        });
      }
    }
  );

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
            service.security_opt.includes('no-new-privileges=true'),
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
    assert.deepEqual(
      Object.keys(service.build.args),
      [...dockerfile.matchAll(/^ARG (\w+)=/gm)].map(match => match[1]),
      'a value in .env reaches only the arguments listed here'
    );
    assert.equal(
      service.build.args.ACCEPT_AGENT_TERMS,
      '${ACCEPT_AGENT_TERMS:-false}'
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

  it('keeps the daemon hardening consistent across Compose layouts', async () => {
    const standalone = await readYaml('deploy/compose/compose.yaml');
    const cluster = await readYaml('deploy/compose/compose.cluster.yaml');
    for (const service of Object.values(cluster.services)) {
      const node = /** @type {Record<string, unknown>} */ (service);
      if (!String(node.image).includes('vespiary')) {
        continue;
      }
      for (const key of ['read_only', 'tmpfs', 'cap_drop', 'security_opt']) {
        assert.deepEqual(node[key], standalone.services.vespiary[key], key);
      }
    }
  });

  it('pins one PostgreSQL image in both files, so one Dependabot pull request bumps it everywhere CI reads it', async () => {
    const compose = await readYaml('deploy/compose/compose.yaml');
    const cluster = await readYaml('deploy/compose/compose.cluster.yaml');
    assert.equal(
      cluster.services.postgres.image,
      compose.services.postgres.image
    );
    assert.deepEqual(
      cluster.services.postgres.healthcheck,
      compose.services.postgres.healthcheck
    );
  });
});

it('selects the confined parent-review profiles across container deployments', async t => {
  const seccompPath = 'deploy/coder/docker/vespiary-seccomp.json';
  const apparmor = 'vespiary-container';
  const profileText = await readText(seccompPath);
  const profile = JSON.parse(profileText);
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
  const allowed = new Set(
    profile.syscalls
      .filter(
        (/** @type {{ action: string }} */ rule) =>
          rule.action === 'SCMP_ACT_ALLOW'
      )
      .flatMap((/** @type {{ names: string[] }} */ rule) => rule.names)
  );
  for (const call of ['clone', 'mount', 'pivot_root', 'umount2', 'unshare']) {
    assert.ok(allowed.has(call), call);
  }
  for (const call of ['bpf', 'init_module', 'keyctl', 'open_by_handle_at']) {
    assert.ok(!allowed.has(call), call);
  }
  const policy = await readText(`deploy/apparmor/${apparmor}`);
  assert.match(
    policy,
    /^profile vespiary-container flags=\(attach_disconnected,mediate_deleted\)/m
  );

  for (const name of ['compose.yaml', 'compose.cluster.yaml']) {
    await t.test(name, async () => {
      const path = `deploy/compose/${name}`;
      const compose = await readYaml(path);
      for (const service of Object.values(compose.services)) {
        if (String(service.image).includes('vespiary')) {
          assert.ok(
            service.security_opt.includes(
              `seccomp=\${VESPIARY_SECCOMP_PROFILE:-${relative(dirname(path), seccompPath)}}`
            )
          );
          assert.ok(
            service.security_opt.includes(
              `apparmor=\${VESPIARY_APPARMOR_PROFILE:-${apparmor}}`
            )
          );
        }
      }
    });
  }
  await t.test('plain Docker', async () => {
    const docs = await readText('docs/deployment/docker.md');
    assert.ok(docs.includes(`--security-opt seccomp=${seccompPath}`));
    assert.ok(docs.includes(`--security-opt apparmor=${apparmor}`));
  });
  await t.test('Coder Docker', async () => {
    const code = await readText('deploy/coder/docker/main.tf');
    assert.match(
      code,
      /seccomp=\$\{jsonencode\(jsondecode\(file\("\$\{path\.module\}\/vespiary-seccomp\.json"\)\)\)\}/
    );
    assert.match(code, /default\s+= "vespiary-container"/);
    assert.ok(code.includes('apparmor=${var.apparmor_profile}'));
  });
  await t.test('Kubernetes', async () => {
    const values = await readYaml('deploy/helm/vespiary/review-values.yaml');
    assert.deepEqual(values.securityContext.seccompProfile, {
      type: 'Localhost',
      localhostProfile: 'vespiary-seccomp.json',
    });
    assert.equal(
      values.podAnnotations[
        'container.apparmor.security.beta.kubernetes.io/vespiary'
      ],
      `localhost/${apparmor}`
    );
  });
  await t.test('release smoke test', async () => {
    const workflow = await readYaml('.github/workflows/docker.yml');
    const smoke = workflow.jobs.build.steps.find(
      (/** @type {{ name?: string }} */ step) =>
        step.name === 'Export a parent review in the runtime image'
    );
    assert.match(smoke.run, /docker compose -f deploy\/compose\/compose\.yaml/);
    assert.doesNotMatch(smoke.run, /unconfined|--privileged|--cap-add/);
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
    port: 7700,
    nodePath: '/usr/local/bin/node',
    entry: '/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs',
  });
  for (const [from, read] of Object.entries({
    '`vespiary install service`': async () =>
      agentUnits['vespiary-agent@.service'],
    'deploy/systemd': () => readText('deploy/systemd/vespiary-agent@.service'),
    'the Coder template': async () => {
      const text = await readText(
        'deploy/coder/vm-azure/cloud-init/cloud-config.yaml.tftpl'
      );
      const [, unit = ''] = text.split('vespiary-agent@.service\n', 2);

      return unit.split('  - path:', 1)[0];
    },
  })) {
    it(`the agent unit of ${from} keeps the memory of a wrapper to itself`, async () => {
      const text = await read();
      const unit = directives(text);
      assert.match(
        unit.get('ExecStart')?.[0] ?? '',
        /\bnode --disable-sigusr1 .*vespiary.* exec-wrapper --socket\b/
      );
      assert.deepEqual(unit.get('LimitCORE'), ['0']);
    });
  }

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

it('preserves release values in Kubernetes review instructions', async t => {
  const guide = await readText('docs/deployment/kubernetes.md');
  const review = guide.split('## Review isolation')[1]?.split('## ')[0] ?? '';
  const commands =
    review
      .replaceAll(/\\\n +/g, ' ')
      .match(/^helm .*review-values[.]yaml$/gm) ?? [];
  assert.equal(commands.length, 2);
  for (const verb of ['install', 'upgrade']) {
    await t.test(verb, () => {
      const command = commands.find(line =>
        line.startsWith(`helm ${verb} vespiary `)
      );
      assert.ok(command);
      assert.equal(command.includes('--reuse-values'), verb === 'upgrade');
      if (verb === 'upgrade') {
        assert.match(
          review.slice(0, review.indexOf('helm upgrade')),
          /#upgrades/
        );
      }
    });
  }
});
