---
display_name: Vespiary (Docker)
description: A Vespiary node in a Docker container, with its data in a volume
icon: /icon/docker.svg
tags: [docker, vespiary, agents]
---

# Vespiary on Docker

Each workspace runs [Vespiary](https://github.com/ovflowd/vespiary) in a container on the
provisioner's Docker host, with its data in a Docker volume that survives restarts.

```sh
coder templates push vespiary-docker
```

Its parameters take the providers and models, the owner, projects, the dashboard URL, provider
accounts and chat channels (credentials as ephemeral parameters). Then run `vespiary setup-code` in
the workspace's terminal and open the dashboard: with the workspace's **Vespiary** button if you
gave its URL as the dashboard URL parameter, or at `http://localhost:7700` after
`coder port-forward <workspace> --tcp 7700:7700`.

The guide, with what the template does and how to log in agents, is
[docs/deployment/coder.md](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/coder.md).
