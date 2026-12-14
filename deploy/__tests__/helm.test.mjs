import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isObject, validateSchema } from '#test/json-schema.mjs';
import { listFiles, readText, readYaml } from '#test/repo.mjs';

const CHART = 'deploy/helm/vespiary';

const chart = await readYaml(`${CHART}/Chart.yaml`);
const values = await readYaml(`${CHART}/values.yaml`);
const schemaText = await readText(`${CHART}/values.schema.json`);
const schema = JSON.parse(schemaText);
const templates = await listFiles(`${CHART}/templates`, name =>
  /\.(ya?ml|tpl|txt)$/.test(name)
);
const ciValues = await listFiles(`${CHART}/ci`, name => name.endsWith('.yaml'));

/**
 * Follows a key path through nested objects.
 *
 * @param {any} root - The values tree
 * @param {string[]} path - Keys to follow
 * @returns {{ found: boolean, node: unknown }} Whether every key exists, and the value reached
 */
const lookup = (root, path) => {
  let node = root;
  for (const key of path) {
    if (!isObject(node) || !Object.hasOwn(node, key)) {
      return { found: false, node: undefined };
    }
    node = node[key];
  }
  return { found: true, node };
};

describe('Helm chart', () => {
  it('versions the app as package.json does', async () => {
    const manifest = await readText('package.json');
    const pkg = JSON.parse(manifest);
    assert.equal(chart.apiVersion, 'v2');
    assert.equal(chart.name, 'vespiary');
    assert.equal(chart.appVersion, pkg.version);
    assert.match(chart.version, /^\d+\.\d+\.\d+$/);
  });

  it('pulls the image the release workflow publishes', async () => {
    const workflow = await readYaml('.github/workflows/release.yml');
    assert.equal(workflow.env.IMAGE, 'ghcr.io/${{ github.repository }}');
    assert.equal(values.image.repository, 'ghcr.io/ovflowd/vespiary');
  });

  it('only reads values that values.yaml defines', async () => {
    for (const path of templates) {
      const text = await readText(path);
      for (const [reference] of text.matchAll(
        /\.Values(?:\.[A-Za-z_][A-Za-z0-9_]*)+/g
      )) {
        const keys = reference.split('.').slice(2);
        const { found } = lookup(values, keys);
        assert.ok(
          found,
          `${path} reads ${reference}, which values.yaml does not define`
        );
      }
    }
  });

  it('documents every top-level value in the schema, and takes global as a subchart', () => {
    const documented = Object.keys(schema.properties).filter(
      key => key !== 'global'
    );
    assert.deepEqual(documented.toSorted(), Object.keys(values).toSorted());
    assert.deepEqual(
      validateSchema(schema, {
        global: { imageRegistry: 'registry.example.com' },
      }),
      []
    );
  });

  it('takes trustProxy as Helm parses --set: a boolean, or a string of addresses', () => {
    for (const trustProxy of [
      true,
      false,
      'true',
      '10.244.0.0/16,10.245.0.0/16',
    ]) {
      assert.deepEqual(
        validateSchema(schema, { trustProxy }),
        [],
        String(trustProxy)
      );
    }
  });

  it('keeps the cloud metadata endpoints out of reach, with egress open or restricted', async () => {
    const policy = await readText(`${CHART}/templates/networkpolicy.yaml`);
    assert.match(
      policy,
      /policyTypes:\n {4}- Ingress\n {4}- Egress\n/,
      'Egress must not depend on restrict'
    );
    for (const range of ['169.254.0.0/16', 'fd00:ec2::254/128']) {
      assert.ok(values.networkPolicy.egress.except.includes(range), range);
    }
    for (const path of ciValues) {
      const overrides = await readYaml(path);
      for (const peer of overrides?.networkPolicy?.egress?.to ?? []) {
        if (peer.ipBlock?.cidr !== '0.0.0.0/0') {
          continue;
        }
        assert.ok(
          peer.ipBlock.except?.includes('169.254.0.0/16'),
          `${path} opens the metadata endpoint`
        );
      }
    }
  });

  it('lets the helm test pod through a NetworkPolicy that names who may connect', async () => {
    const policy = await readText(`${CHART}/templates/networkpolicy.yaml`);
    const test = await readText(`${CHART}/templates/tests/test-healthz.yaml`);
    const from = /from:\n([\s\S]*?)\{\{- end \}\}/.exec(policy)?.[1] ?? '';
    for (const label of [
      'app.kubernetes.io/instance: {{ $.Release.Name }}',
      'app.kubernetes.io/component: test',
    ]) {
      assert.ok(from.includes(label), label);
      assert.ok(test.includes(label.replace('$.', '.')), label);
    }
  });

  it('accepts its defaults and every CI values file', async () => {
    assert.deepEqual(validateSchema(schema, values), []);
    assert.ok(ciValues.length >= 3);
    for (const path of ciValues) {
      const overrides = await readYaml(path);
      assert.deepEqual(validateSchema(schema, overrides ?? {}), [], path);
    }
  });

  it('rejects an unknown cluster mode, a non-postgres store and stray seed keys', () => {
    assert.notDeepEqual(
      validateSchema(schema, { cluster: { mode: 'swarm' } }),
      []
    );
    assert.notDeepEqual(
      validateSchema(schema, { store: { url: 'mysql://x' } }),
      []
    );
    assert.notDeepEqual(validateSchema(schema, { seed: { setting: {} } }), []);
  });

  it('defaults to the restricted Pod Security profile', () => {
    assert.equal(values.podSecurityContext.runAsNonRoot, true);
    assert.equal(values.podSecurityContext.runAsUser, 10001);
    assert.equal(
      values.podSecurityContext.seccompProfile.type,
      'RuntimeDefault'
    );
    assert.equal(values.securityContext.allowPrivilegeEscalation, false);
    assert.equal(values.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(values.securityContext.capabilities.drop, ['ALL']);
    assert.equal(values.networkPolicy.enabled, true);
  });

  it('probes /healthz and /readyz', () => {
    assert.equal(values.livenessProbe.httpGet.path, '/healthz');
    assert.equal(values.readinessProbe.httpGet.path, '/readyz');
    assert.equal(values.startupProbe.httpGet.path, '/healthz');
  });

  it('never renders a master key, so an offline render (Argo CD, helm template) cannot replace it', async () => {
    for (const path of templates) {
      const text = await readText(path);
      assert.doesNotMatch(text, /randBytes|randAlphaNum|genPrivateKey/, path);
    }
    const statefulset = await readText(`${CHART}/templates/statefulset.yaml`);
    const keyFile =
      /\{\{- if \.Values\.masterKey\.existingSecret \}\}\n\s*- name: VESPIARY_MASTER_KEY_FILE/;
    assert.match(
      statefulset,
      keyFile,
      'without existingSecret the daemon keeps the key on its volume'
    );
    assert.equal(
      /\n\s*- name: VESPIARY_HOME\n\s*value: (\S+)/.exec(statefulset)?.[1],
      '/var/lib/vespiary'
    );
    assert.match(
      statefulset,
      /- name: data\n\s*mountPath: \/var\/lib\/vespiary/
    );
  });

  it('requires masterKey.existingSecret where a key on the volume cannot work', async () => {
    const helpers = await readText(`${CHART}/templates/_helpers.tpl`);
    assert.match(
      helpers,
      /cluster\.mode member needs masterKey\.existingSecret/
    );
    assert.match(
      helpers,
      /a PostgreSQL store without persistence needs masterKey\.existingSecret/
    );
    const member = await readYaml(`${CHART}/ci/member-values.yaml`);
    assert.ok(member.masterKey.existingSecret);
  });

  it('refuses more than one replica without a shared store', async () => {
    const helpers = await readText(`${CHART}/templates/_helpers.tpl`);
    assert.match(helpers, /replicaCount > 1 needs cluster\.mode member/);
    assert.doesNotMatch(helpers, /needs cluster\.mode member[^"]*or satellite/);
    assert.match(helpers, /cluster\.mode member needs a PostgreSQL store/);
    const statefulset = await readText(`${CHART}/templates/statefulset.yaml`);
    assert.match(statefulset, /^\{\{- include "vespiary\.validate" \. \}\}/);
  });

  it('runs a satellite as one pod, since its node token binds to one node', async () => {
    const helpers = await readText(`${CHART}/templates/_helpers.tpl`);
    assert.match(
      helpers,
      /if and \(gt \(int \.Values\.replicaCount\) 1\) \(eq \$mode "satellite"\)/
    );
    assert.match(helpers, /cluster\.mode satellite runs one pod per release/);
    const satellite = await readYaml(`${CHART}/ci/satellite-values.yaml`);
    assert.ok((satellite.replicaCount ?? 1) <= 1);
  });

  it('lints every CI values file strictly in CI (the defaults without -f)', async () => {
    const workflow = await readText('.github/workflows/ci.yml');
    assert.match(workflow, new RegExp(`helm lint --strict ${CHART}\n`));
    for (const file of ciValues.filter(
      path => !path.endsWith('/default-values.yaml')
    )) {
      assert.ok(
        workflow.includes(`helm lint --strict ${CHART} -f ${file}\n`),
        file
      );
    }
  });

  it('does not let the test pod join the Service', async () => {
    const test = await readText(`${CHART}/templates/tests/test-healthz.yaml`);
    assert.doesNotMatch(test, /selectorLabels|vespiary\.labels/);
  });
});
