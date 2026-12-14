# Kubernetes

The Helm chart in [`deploy/helm/vespiary`](../../deploy/helm/vespiary) runs Vespiary as a StatefulSet:
one pod with SQLite on its volume by default, or several members sharing PostgreSQL, or satellites
of a primary elsewhere. It needs Kubernetes 1.29 or later and Helm 3.12 or later. Its
[README](../../deploy/helm/vespiary/README.md) lists every value.

## One pod

There is no published image before the first release. Until then, build it from the clone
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

The daemon writes the master key to its volume on the first start (`/var/lib/vespiary/master.key`),
next to the data it protects. The chart never renders it, so neither an upgrade nor a GitOps tool
that renders templates without cluster access (Argo CD, `helm template` piped to `kubectl apply`)
can replace it. Back it up:

```sh
kubectl -n vespiary exec vespiary-0 -- cat /var/lib/vespiary/master.key
```

With SQLite the key sits on the same volume as the store, so a snapshot of that volume holds every
secret: keep snapshots as safe as the key, or keep the key elsewhere. For that, create a Secret
yourself and pass `masterKey.existingSecret`. Members need one (they share a store, so they must
share the key), and so does a PostgreSQL store without persistence, where the key would go with the
pod while the data stays. The chart reads the Secret's `master.key` key:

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

`"true"` would trust those headers from any peer, and with an empty `ingressFrom` any pod in the
cluster can reach Vespiary directly.

With the ingress enabled, the chart seeds `instance.publicUrl`, `dashboard.rpId` and
`dashboard.origins` from `ingress.host`, so passkeys work on the first start. A `dashboard` or
`instance` section in `seed.settings` replaces that part: set those keys yourself there. Passkeys
need TLS: keep `tls.enabled`.

## Configuration as code

`seed` is the `seed:` part of the bootstrap config ([configuration.md](../configuration.md#seed)):
settings, projects, people and accounts. It fills only what is empty, so the dashboard and the CLI
stay in charge after the first start. To apply it over what exists, import the copy in the pod:

```sh
kubectl -n vespiary exec vespiary-0 -- vespiary config import --force /etc/vespiary/config/config.yaml
```

Secrets come in through `extraEnv` and `env:` references:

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

Agent CLIs are not in the image. Install them once into the volume (`kubectl exec ... -- vespiary
install agents claude,codex`), or build an image `FROM` the Vespiary image with them and your
projects' toolchains ([docker.md](docker.md#agent-clis)). Codex's sandbox needs user namespaces,
which `RuntimeDefault` seccomp often blocks ([docker.md](docker.md#things-to-know)).

## Several members

Members share a PostgreSQL. [CloudNativePG](https://cloudnative-pg.io) is a good fit, and its app
Secret has the connection URL under `uri`:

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

Every pod runs jobs; one leads and runs the orchestrator and the chat bots, and another takes over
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

The chart reads the Secret's `node-token` key:

```sh
kubectl -n vespiary create secret generic vespiary-node-token --from-literal=node-token=<token>
```

Run one pod per release (the chart refuses a `replicaCount` above 1 for a satellite): a node token
binds to the first node that joins with it, so each extra satellite needs its own release and its
own token.

## Security defaults

The pod runs as user 10001 with a read-only root filesystem, no capabilities, `RuntimeDefault`
seccomp and no service account token. A NetworkPolicy allows ingress to port 7700 only from
`networkPolicy.ingressFrom`, or from anywhere when that list is empty, so any ingress controller
works out of the box. Egress is open by default, because agents need their providers, git hosts
and package registries, except for `networkPolicy.egress.except`: the link-local ranges where cloud
metadata endpoints (169.254.169.254 on AWS, GCP and Azure) hand the node's credentials to any pod
that asks. `networkPolicy.egress.restrict` with `egress.to` narrows egress to those peers, and DNS
stays allowed; keep the metadata ranges out of them. On a CNI that does not enforce NetworkPolicy,
block the metadata endpoint at the node (IMDSv2 with a hop limit of 1, GKE Workload Identity).

Running pods end jobs when they stop. Before a planned restart, drain the node
(`vespiary nodes drain <id>`) and wait for its jobs; otherwise they go back to the queue and start
over.

## Tests

`helm test vespiary -n vespiary` checks that the Service answers `/readyz`.
