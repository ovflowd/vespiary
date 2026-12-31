# Kubernetes

The Helm chart in [`deploy/helm/vespiary`](../../deploy/helm/vespiary) runs Vespiary as a
StatefulSet: one pod with PostgreSQL or SQLite, several members sharing PostgreSQL, or satellites
of a primary elsewhere. It needs Kubernetes 1.29 or later and Helm 3.12 or later. Its
[README](../../deploy/helm/vespiary/README.md) lists every value.

## One pod

For jobs that need Bubblewrap, follow the [review isolation setup](#review-isolation) when
installing the chart.

```sh
git clone https://github.com/ovflowd/vespiary.git
helm install vespiary ./vespiary/deploy/helm/vespiary --namespace vespiary --create-namespace --wait \
  --set postgresql.enabled=true
kubectl -n vespiary exec vespiary-0 -- vespiary setup-code
kubectl -n vespiary port-forward svc/vespiary 7700:7700
```

Open `http://localhost:7700` and register a passkey. The CLI works inside the pod:
`kubectl -n vespiary exec -it vespiary-0 -- vespiary status`.

`postgresql.enabled=true` runs PostgreSQL beside the daemon in its pod, with a volume of its own. A
random password is made on the first start and stays with the data, and the daemon's role owns one
database and nothing else. Leave it out to keep SQLite on the pod's volume. The chart leaves it off
by itself, so that upgrading an existing release never moves it to an empty database: set it when you
install, not later. Installed again over the volume of a release that used SQLite, the daemon does not
start on the empty database: leave the value out to keep that data.

To [back up](bare-metal.md#backups) either database, run
`kubectl -n vespiary exec vespiary-0 -- vespiary backup /var/lib/vespiary/backup.vbak`, copy the file
out with `kubectl cp` and delete it in the pod. Keep copies of the backup key
(`vespiary backup-key show`) and of the master key apart from it. Without a persistent volume the
backup key goes with the pod: save it after your first backup.

Jobs run as the daemon's user in the pod, as there is no [agent user](../security.md#agent-user).
They can read `backup.key` and every backup kept in the volume, as they can `master.key`.

The image has no agent CLIs. Install them into the volume with `vespiary install agents`, or build
your own image with them and your projects' toolchains ([docker.md](docker.md#agent-clis)).

## Review isolation

For read-only reviews of completed Git jobs and other jobs that need Bubblewrap, use the
[review values file](../../deploy/helm/vespiary/review-values.yaml). It selects the same
confined runtime profiles as the [Docker deployment](docker.md#review-isolation).

On each eligible AppArmor-enabled Linux node, load `deploy/apparmor/vespiary-container` as shown
in the Docker guide. On each eligible Linux node, install
`deploy/coder/docker/vespiary-seccomp.json` as `vespiary-seccomp.json` under the kubelet's `seccomp`
directory (normally `/var/lib/kubelet/seccomp`). The host must allow unprivileged user namespaces
and UID/GID mappings. [Kubernetes seccomp](https://kubernetes.io/docs/tutorials/security/seccomp/),
[Kubernetes AppArmor](https://kubernetes.io/docs/tutorials/security/apparmor/)

Apply the values after preparing the nodes. If only some nodes have the profiles, use a
`nodeSelector` for those nodes. On clusters without AppArmor, omit the AppArmor annotation from
the values file.

For a fresh install, include any other deployment values before the review values file.

```sh
helm install vespiary ./deploy/helm/vespiary \
  --namespace vespiary --create-namespace --wait \
  -f ./deploy/helm/vespiary/review-values.yaml
```

For an existing release, use its installed chart version and reuse its values to preserve the
store, Secret references and image pins. For a shared PostgreSQL store, first follow the
[upgrade shutdown procedure](#upgrades). Drain the cluster, pause reconciliation, record replica
counts, scale to zero and wait for every member sharing the store to exit, including those
outside this release. Include `--set replicaCount=<previous-count>` on the upgrade if needed
to restore the recorded count.

```sh
helm upgrade vespiary ./deploy/helm/vespiary \
  --namespace vespiary --reuse-values --wait \
  -f ./deploy/helm/vespiary/review-values.yaml
```

Restore other members to their recorded counts, resume reconciliation with the updated values
and undrain the cluster. After either installation or upgrade, verify isolation.

```sh
kubectl -n vespiary exec vespiary-0 -- vespiary doctor
```

## The master key

The daemon writes the master key to its volume on the first start. The chart never renders it, so
neither an upgrade nor a GitOps tool that renders templates offline (Argo CD, `helm template`
piped to `kubectl apply`) can replace it. Back it up:

```sh
kubectl -n vespiary exec vespiary-0 -- cat /var/lib/vespiary/master.key
```

With SQLite, a snapshot of the volume holds the key and every secret it protects. Keep snapshots
as safe as the key, or keep the key in a Secret of your own and pass `masterKey.existingSecret`.
You need that Secret for members, which share a store and so must share the key, and for a
PostgreSQL store without persistence, where the key would go with the pod. The chart reads the
Secret's `master.key` key:

```sh
kubectl -n vespiary create secret generic vespiary-master-key --from-literal=master.key="$(openssl rand -base64 32)"
```

To keep the key a pod already has, use the output of the `cat` above in place of `openssl`.

## With an ingress

```yaml
# values.yaml
ingress:
  enabled: true
  className: nginx
  host: vespiary.example.com
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt
  tls:
    enabled: true
# The ingress controller's pod addresses, comma-separated: only they may set X-Forwarded-For and
# X-Forwarded-Proto, which pick the client address for rate limits and the session cookie's flags.
trustProxy: "10.244.0.0/16"
networkPolicy:
  ingressFrom:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: ingress-nginx
```

`trustProxy: "true"` would trust those headers from any peer, and without `ingressFrom` any pod in
the cluster can reach Vespiary directly.

With the ingress enabled, the chart seeds `instance.publicUrl`, `dashboard.rpId` and
`dashboard.origins` from `ingress.host`, so passkeys work on the first start. A `dashboard` or
`instance` section in `seed.settings` replaces that part, so set those keys there yourself.
Passkeys need TLS: keep `tls.enabled`.

## Configuration as code

`seed` is the `seed:` part of the bootstrap config ([configuration.md](../configuration.md#seed)):
settings, projects, people and accounts. On a start, Vespiary adds the settings, projects and people
that are missing, so the dashboard and the CLI stay in charge after the first one. It adds no
accounts: you import those below. Pass secrets through `extraEnv` and `env:` references:

```yaml
extraEnv:
  - name: OPENAI_API_KEY
    valueFrom: { secretKeyRef: { name: vespiary-providers, key: openai } }
seed:
  settings:
    orchestrator: { provider: claude }
    swarm: { provider: codex, maxConcurrentJobs: 4 }
  projects:
    - { name: web, sourceKind: git, source: "https://github.com/me/web.git", defaultBranch: main }
  accounts:
    - { provider: codex, label: team, authKind: api_key, secret: env:OPENAI_API_KEY }
```

To add the accounts, review the [terms](../legal.md) of their providers and import the copy in the
pod. Until then, every start logs a warning that names the missing ones.

```sh
kubectl -n vespiary exec vespiary-0 -- vespiary config import --accept-terms /etc/vespiary/config/config.yaml
```

Add `--force` to apply the seed over what already exists.

## Several members

Members share a PostgreSQL. [CloudNativePG](https://cloudnative-pg.io) is a good fit: its app
Secret has the connection URL under `uri`. That URL does not ask for encryption. If you trust the
cluster's network, say so in `extraEnv` with `PGSSLMODE: disable`. Otherwise make a Secret whose URL
checks the [certificate](../configuration.md#bootstrap-config).

```yaml
replicaCount: 2
cluster:
  mode: member
store:
  existingSecret: vespiary-pg-app # CloudNativePG's <cluster>-app Secret
  existingSecretKey: uri
extraEnv:
  - name: PGSSLMODE
    value: disable
masterKey:
  existingSecret: vespiary-master-key # one key for every member
```

Every pod runs jobs. One leads and runs the orchestrator and the chat bots, and another takes over
within 25 seconds when it goes. The Service sends dashboard traffic to any ready pod, and a
PodDisruptionBudget keeps one up during node drains. [cluster.md](../cluster.md) explains the
trade-offs.

## Satellites

```yaml
cluster:
  mode: satellite
  primaryUrl: https://vespiary.example.com
  nodeToken:
    existingSecret: vespiary-node-token # from `vespiary tokens create --role node` on the primary
  labels: [gpu]
```

Create the Secret with the token under `node-token`:

```sh
kubectl -n vespiary create secret generic vespiary-node-token --from-literal=node-token=<token>
```

A node token binds to the first node that joins with it, so the chart refuses a `replicaCount`
above 1 for a satellite. Give each extra satellite its own release and token.

## Security defaults

- The pod runs as user 10001 with a read-only root filesystem, no capabilities and no service
  account token. It uses `RuntimeDefault` seccomp unless you select the
  [review profiles](#review-isolation).
- A NetworkPolicy lets only `networkPolicy.ingressFrom` reach port 7700. Empty, the default, allows
  anyone, so any ingress controller works out of the box.
- Egress is open, because agents need their providers, git hosts and package registries, except to
  `networkPolicy.egress.except`: the addresses where cloud metadata endpoints (169.254.169.254 on
  AWS, GCP and Azure, their IPv6 addresses, Azure's wire server) hand the node's credentials to any
  pod that asks. To allow only DNS and the peers in `egress.to`, set
  `networkPolicy.egress.restrict`, and keep these addresses out of `egress.to`.
- On a CNI that does not enforce NetworkPolicy, block the metadata endpoint at the node (IMDSv2
  with a hop limit of 1, GKE Workload Identity).

## Restarts and tests

A pod ends its running jobs when it stops, and they go back to the queue to start over. Before a
planned restart, drain the node with `vespiary nodes drain <id>` and wait for its jobs.

`helm test vespiary -n vespiary` checks that the Service answers `/readyz`.

## Upgrades

If you run a 0.3.0 release candidate, start with [Move to 0.1.0](../updates.md#move-to-010).

For a shared PostgreSQL store, drain the cluster and pause any automation that would restart
members before upgrading. Record each StatefulSet's replica count and scale it to zero. For the
default release name and namespace:

```sh
kubectl -n vespiary scale statefulset vespiary --replicas=0
kubectl -n vespiary get pods -l app.kubernetes.io/instance=vespiary
```

Wait until every Vespiary member pod has exited. Stop and wait for members in other releases,
clusters or hosts that use the same store as well. The first upgraded member migrates the database
on startup.

Upgrade with `helm upgrade <release> <chart> --namespace <namespace> --reuse-values --set-string
image.tag=<version> --set replicaCount=<previous-count> --wait`. If you persist values in Git,
update the image pin and restore the replica count there. If `image.digest` is set, update it to
the new image's digest too, since the digest takes precedence. Resume reconciliation with the
updated values, then undrain the members. Upgrade satellites after the primary or members are
ready. See [Several nodes](bare-metal.md#several-nodes).
