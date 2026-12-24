---
display_name: Vespiary (Azure VM)
description: A Vespiary node on an Azure VM, with its data on a managed disk
icon: /icon/azure.png
tags: [vm, linux, azure, vespiary, agents]
---

# Vespiary on an Azure VM

Each workspace runs [Vespiary](https://github.com/ovflowd/vespiary) on an Ubuntu 24.04 VM. The VM
is rebuilt on every start and deleted on stop. A managed disk mounted at `/home` keeps the data.

```sh
coder templates push vespiary-azure --variable azure_subscription_id=<subscription-id>
```

The parameters set the providers and models, the owner, projects, the dashboard URL, provider
accounts, chat channels, region, VM size, data disk size and agent CLIs. Credentials are ephemeral
parameters: they apply only to the build you enter them in.

With the address of a Vespiary you already run and a join code from `vespiary nodes add`, the workspace
becomes a node of that one instead, and you can skip the next step.

In the workspace's terminal, run `vespiary setup-code`. Then open the dashboard with the
workspace's **Vespiary** button if you gave its URL as the dashboard URL parameter, or at
`http://localhost:7700` after `coder port-forward <workspace> --tcp 7700:7700`.

[docs/deployment/coder.md](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/coder.md)
has the full guide, including what cloud-init sets up, why the `vespiary` user has no `sudo`, how
to stop a workspace cleanly (a stop detaches the data disk from the running VM) and how to upgrade
a cluster.
