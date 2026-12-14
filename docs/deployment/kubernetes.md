# Kubernetes

The Helm chart in [`deploy/helm/vespiary`](../../deploy/helm/vespiary) runs Vespiary as a StatefulSet:
one pod with SQLite on its volume by default, or several members sharing PostgreSQL, or satellites
of a primary elsewhere. It needs Kubernetes 1.29 or later and Helm 3.12 or later (CI uses Helm 4). Its
[README](../../deploy/helm/vespiary/README.md) lists every value.

## One pod

```sh
git clone https://github.com/ovflowd/vespiary.git
helm install vespiary ./vespiary/deploy/helm/vespiary --namespace vespiary --create-namespace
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
pod while the data stays.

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

With `ingress.host` set, the chart seeds `instance.publicUrl`, `dashboard.rpId` and
`dashboard.origins` from it, so passkeys work on the first start. Passkeys need TLS: keep
`tls.enabled`.

## Configuration as code

`seed` is the `seed:` part of the bootstrap config ([configuration.md](../configuration.md#seed)):
settings, projects, people and accounts. It fills only what is empty, so the dashboard and the CLI
stay in charge after the first start; `vespiary config import --force` applies it over what exists.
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
install agents claude,codex`), or build an image `FROM ghcr.io/ovflowd/vespiary:<version>` with
them and your projects' toolchains ([docker.md](docker.md#agent-clis)).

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
within about 20 seconds when it goes. The Service sends dashboard traffic to any ready pod, and a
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
