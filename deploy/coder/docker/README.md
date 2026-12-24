---
display_name: Vespiary (Docker)
description: A Vespiary node in a Docker container, with its data in a volume
icon: /icon/docker.svg
tags: [docker, vespiary, agents]
---

# Vespiary on Docker

Each workspace runs [Vespiary](https://github.com/ovflowd/vespiary) in a container on the
provisioner's Docker host. Its data lives in a Docker volume that survives restarts.

Load the [Vespiary AppArmor profile](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/docker.md#review-isolation)
on the provisioner's Docker host before starting workspaces if the host uses AppArmor.

```sh
coder templates push vespiary-docker
```

The parameters set the providers and models, the owner, projects, the dashboard URL, provider
accounts and chat channels. Credentials are ephemeral parameters: they apply only to the build you
enter them in.

With the address of a Vespiary you already run and a join code from `vespiary nodes add`, the workspace
becomes a node of that one instead, and you can skip the next step.

In the workspace's terminal, run `vespiary setup-code`. Then open the dashboard with the
workspace's **Vespiary** button if you gave its URL as the dashboard URL parameter, or at
`http://localhost:7700` after `coder port-forward <workspace> --tcp 7700:7700`.

Jobs and the Coder agent run as the same user and are not kept apart, nor are the credentials given
in the current build, so use this template only with repositories and people you trust with that.

[docs/deployment/coder.md](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/coder.md)
has the full guide, including what the template does and how to log in agents.
