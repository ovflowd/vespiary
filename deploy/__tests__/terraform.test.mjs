import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';

import { listFiles, readText } from '#test/repo.mjs';

const mains = await listFiles('deploy', name => name === 'main.tf');
/** Every folder with a template, without the modules `terraform init` puts there. */
const templates = mains
  .filter(path => !path.includes('/.terraform/'))
  .map(path => dirname(path));

describe('Terraform templates', () => {
  for (const dir of templates) {
    it(`${dir} bounds its provider versions and commits a lock file`, async () => {
      const main = await readText(`${dir}/main.tf`);
      const providers =
        /required_providers \{([\s\S]*?)\n {2}\}/.exec(main)?.[1] ?? '';
      assert.ok(providers, `${dir} has no required_providers`);
      for (const [, version] of providers.matchAll(
        /^\s+version\s+=\s+"([^"]+)"/gm
      )) {
        assert.ok(
          /[<~]/.test(/** @type {string} */ (version)),
          `unbounded version ${version} in ${dir}`
        );
      }
      const lock = await readText(`${dir}/.terraform.lock.hcl`);
      for (const [, source] of providers.matchAll(
        /source\s+=\s+"([a-z0-9-]+\/[a-z0-9-]+)"/g
      )) {
        assert.ok(
          lock.includes(`registry.terraform.io/${source}`),
          `${source} is not in the lock file`
        );
      }
    });
  }
});

describe('Terraform templates for a cloud machine', () => {
  const clouds = ['azure', 'aws', 'gcp'];

  it('take the same variables, but for the account, the place and the default size', async () => {
    const mainOf = await Promise.all(
      clouds.map(cloud => readText(`deploy/terraform/${cloud}/main.tf`))
    );
    const [azure, aws, gcp] = mainOf.map(main =>
      [...main.matchAll(/^variable "([a-z_]+)" \{\n[\s\S]*?\n\}\n/gm)]
        .filter(
          ([, name = '']) =>
            !['subscription_id', 'project', 'region', 'zone'].includes(name)
        )
        .map(([text, name]) =>
          name === 'size' ? text.replace(/default .*/, '') : text
        )
    );
    assert.equal(azure?.length, 6);
    assert.deepEqual(aws, azure);
    assert.deepEqual(gcp, azure);
  });

  // Take a cloud out once a machine there joined, came back after a reboot
  // and was destroyed.
  for (const [cloud, name] of [
    ['azure', 'Azure'],
    ['aws', 'AWS'],
    ['gcp', 'Google Cloud'],
  ]) {
    it(`say that ${name} has not been tested on a real account`, async () => {
      const readme = await readText(`deploy/terraform/${cloud}/README.md`);
      assert.match(
        readme,
        new RegExp(`has not been tested on a real ${name}\\s+account`)
      );
      const guide = await readText('docs/deployment/cloud.md');
      const section = /\n## With Terraform\n([\s\S]*?)\n## /.exec(guide)?.[1];
      assert.match(
        section ?? '',
        new RegExp(`\\*\\*[^*]*${name}[^*]*not been tested on a real account`)
      );
    });
  }
});
