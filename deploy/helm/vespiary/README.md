# Vespiary Helm chart

Runs [Vespiary](https://github.com/ovflowd/vespiary) on Kubernetes 1.29 or later as a StatefulSet.
This page lists the values. The guide is
[docs/deployment/kubernetes.md](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/kubernetes.md).

```sh
helm install vespiary ./deploy/helm/vespiary --namespace vespiary --create-namespace --wait \
  --set postgresql.enabled=true -f my-values.yaml
```

A new installation of one pod keeps its data in PostgreSQL with `postgresql.enabled=true`, and in
SQLite without it. The default stays `false` so that an upgrade never moves a release to an empty
database.

`values.schema.json` validates the values, so a typo fails at install time instead of being
ignored. The chart also refuses combinations that cannot work:

- More than one replica outside `member` mode. A satellite runs one pod, because its node token
  binds to one node.
- `member` mode without a PostgreSQL store, or without `masterKey.existingSecret`.
- A PostgreSQL store with neither persistence nor `masterKey.existingSecret`.
- `postgresql.enabled` with a `store` of your own, or outside `standalone` mode.
- `satellite` mode without `cluster.primaryUrl` and `cluster.nodeToken.existingSecret`.
- A `store.url` that is not `postgres://`, or an ingress without a host.

## Values

| Value                                                                  | Default                                                                   | Notes                                                                                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image.repository`                                                     | `ghcr.io/ovflowd/vespiary`                                                |                                                                                                                                                     |
| `image.tag`                                                            | the chart's `appVersion`                                                  |                                                                                                                                                     |
| `image.digest`                                                         | `""`                                                                      | `sha256:...`; wins over the tag                                                                                                                     |
| `image.pullPolicy`                                                     | `IfNotPresent`                                                            |                                                                                                                                                     |
| `imagePullSecrets`                                                     | `[]`                                                                      |                                                                                                                                                     |
| `nameOverride`, `fullnameOverride`                                     | `""`                                                                      |                                                                                                                                                     |
| `replicaCount`                                                         | `1`                                                                       | More than one needs `member` mode                                                                                                                   |
| `cluster.mode`                                                         | `standalone`                                                              | `standalone`, `member` or `satellite`                                                                                                               |
| `cluster.labels`                                                       | `[]`                                                                      | Job labels the pods accept                                                                                                                          |
| `cluster.capacity`                                                     | `null`                                                                    | Jobs at once per pod; `null` uses `swarm.maxConcurrentJobs`                                                                                         |
| `cluster.primaryUrl`                                                   | `""`                                                                      | Satellite: the primary's URL                                                                                                                        |
| `cluster.nodeToken.existingSecret`, `.key`                             | `""`, `node-token`                                                        | Satellite: Secret with a `node` token                                                                                                               |
| `store.url`                                                            | `""`                                                                      | Empty: SQLite on the volume. Or `postgres://...`                                                                                                    |
| `postgresql.enabled`                                                   | `false`                                                                   | New installations: PostgreSQL beside the daemon, its password made in the pod                                                                       |
| `postgresql.image`, `.size`, `.resources`                              | pinned `postgres:18`, `10Gi`, `{}`                                        | The sidecar's image, its volume with `persistence.enabled`, and resources                                                                           |
| `store.existingSecret`, `.existingSecretKey`                           | `""`, `uri`                                                               | The URL from a Secret (for example CloudNativePG's `<cluster>-app`)                                                                                 |
| `masterKey.existingSecret`, `.key`                                     | `""`, `master.key`                                                        | Empty: the daemon writes the key to the volume. Required for `member` mode                                                                          |
| `logLevel`                                                             | `info`                                                                    |                                                                                                                                                     |
| `trustProxy`                                                           | `"false"`                                                                 | The ingress controller's addresses or CIDRs behind an ingress; `"true"` trusts any peer                                                             |
| `seed`                                                                 | `{}`                                                                      | The `seed:` of the bootstrap config: settings, projects, people, accounts                                                                           |
| `extraEnv`, `extraEnvFrom`                                             | `[]`                                                                      | For example provider keys, referenced as `env:NAME` in `seed`                                                                                       |
| `persistence.enabled`                                                  | `true`                                                                    | `false` uses an `emptyDir`: everything is lost with the pod                                                                                         |
| `persistence.storageClass`, `.accessModes`, `.size`, `.annotations`    | `""`, `[ReadWriteOnce]`, `20Gi`, `{}`                                     | Repositories, worktrees and logs live here                                                                                                          |
| `service.type`, `.port`, `.annotations`                                | `ClusterIP`, `7700`, `{}`                                                 |                                                                                                                                                     |
| `ingress.enabled`, `.className`, `.annotations`                        | `false`, `""`, `{}`                                                       |                                                                                                                                                     |
| `ingress.host`                                                         | `""`                                                                      | With `ingress.enabled`, also seeds `instance.publicUrl` and the dashboard's passkey settings, unless `seed.settings` sets `instance` or `dashboard` |
| `ingress.path`, `.pathType`                                            | `/`, `Prefix`                                                             |                                                                                                                                                     |
| `ingress.tls.enabled`, `.secretName`                                   | `true`, `<fullname>-tls`                                                  | Passkeys need TLS                                                                                                                                   |
| `networkPolicy.enabled`                                                | `true`                                                                    |                                                                                                                                                     |
| `networkPolicy.ingressFrom`                                            | `[]`                                                                      | Peers allowed to reach port 7700; empty allows anyone. Name the ingress controller's namespace                                                      |
| `networkPolicy.egress.restrict`, `.to`                                 | `false`, `[]`                                                             | Restrict egress to DNS and these peers                                                                                                              |
| `networkPolicy.egress.except`                                          | link-local and metadata addresses                                         | Unreachable while egress is open: cloud metadata endpoints                                                                                          |
| `serviceAccount.create`, `.name`, `.annotations`                       | `true`, `""`, `{}`                                                        | The token is never mounted                                                                                                                          |
| `podDisruptionBudget.enabled`, `.maxUnavailable`                       | `true`, `1`                                                               | Only with more than one replica                                                                                                                     |
| `resources`                                                            | 500m CPU and 1Gi requested, 8Gi memory limit                              | Agents and builds run in the pod                                                                                                                    |
| `tmpSizeLimit`                                                         | `1Gi`                                                                     | `/tmp`                                                                                                                                              |
| `terminationGracePeriodSeconds`                                        | `60`                                                                      |                                                                                                                                                     |
| `podSecurityContext`, `securityContext`                                | non-root 10001, read-only root, no capabilities, `RuntimeDefault` seccomp |                                                                                                                                                     |
| `podAnnotations`, `podLabels`, `priorityClassName`                     | empty                                                                     |                                                                                                                                                     |
| `nodeSelector`, `tolerations`, `affinity`, `topologySpreadConstraints` | empty                                                                     |                                                                                                                                                     |
| `startupProbe`, `livenessProbe`, `readinessProbe`                      | `/healthz`, `/healthz`, `/readyz`                                         |                                                                                                                                                     |

`ci/*.yaml` has the example values CI lints and renders: defaults, members with CloudNativePG and
a restricted NetworkPolicy, an ingress with cert-manager and a seeded account, and a satellite.
`review-values.yaml` selects the local profiles for
[read-only parent reviews](../../../docs/deployment/kubernetes.md#review-isolation).
