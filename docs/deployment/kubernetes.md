# Kubernetes

The Helm chart in [`deploy/helm/vespiary`](../../deploy/helm/vespiary) runs Vespiary as a
StatefulSet: one pod with SQLite (the default), several members sharing PostgreSQL, or satellites
of a primary elsewhere. It needs Kubernetes 1.29 or later and Helm 3.12 or later. Its
[README](../../deploy/helm/vespiary/README.md) lists every value.

## One pod

No image is published before the first release. Until then, build one from the clone
(`docker build -t <registry>/vespiary:<tag> .`), push it to a registry your cluster can pull from,
and add `--set image.repository=<registry>/vespiary --set image.tag=<tag>` to `helm install`.

```sh
git clone https://github.com/ovflowd/vespiary.git
helm install vespiary ./vespiary/deploy/helm/vespiary --namespace vespiary --create-namespace --wait
kubectl -n vespiary exec vespiary-0 -- vespiary setup-code
kubectl -n vespiary port-forward svc/vespiary 7700:7700
```

Open `http://localhost:7700` and register a passkey. The CLI works inside the pod:
`kubectl -n vespiary exec -it vespiary-0 -- vespiary status`.

The image has no agent CLIs. Install them into the volume with `vespiary install agents`, or build
your own image with them and your projects' toolchains ([docker.md](docker.md#agent-clis)). Codex's
sandbox needs user namespaces, which `RuntimeDefault` seccomp often blocks
([docker.md](docker.md#things-to-know)).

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
settings, projects, people and accounts. It fills only what is empty, so the dashboard and the CLI
stay in charge after the first start. Pass secrets through `extraEnv` and `env:` references:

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

To apply the seed over what already exists, import the copy in the pod:

```sh
kubectl -n vespiary exec vespiary-0 -- vespiary config import --force /etc/vespiary/config/config.yaml
```

## Several members

Members share a PostgreSQL. [CloudNativePG](https://cloudnative-pg.io) is a good fit: its app
Secret has the connection URL under `uri`.

```yaml
replicaCount: 2
cluster:
  mode: member
store:
  existingSecret: vespiary-pg-app # CloudNativePG's <cluster>-app Secret
  existingSecretKey: uri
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

- The pod runs as user 10001 with a read-only root filesystem, no capabilities, `RuntimeDefault`
  seccomp and no service account token.
- A NetworkPolicy lets only `networkPolicy.ingressFrom` reach port 7700. Empty, the default, allows
  anyone, so any ingress controller works out of the box.
- Egress is open, because agents need their providers, git hosts and package registries, except to
  `networkPolicy.egress.except`: the link-local ranges where cloud metadata endpoints
  (169.254.169.254 on AWS, GCP and Azure) hand the node's credentials to any pod that asks. To
  allow only DNS and the peers in `egress.to`, set `networkPolicy.egress.restrict`, and keep the
  metadata ranges out of `egress.to`.
- On a CNI that does not enforce NetworkPolicy, block the metadata endpoint at the node (IMDSv2
  with a hop limit of 1, GKE Workload Identity).

## Restarts and tests

A pod ends its running jobs when it stops, and they go back to the queue to start over. Before a
planned restart, drain the node with `vespiary nodes drain <id>` and wait for its jobs.

`helm test vespiary -n vespiary` checks that the Service answers `/readyz`.
