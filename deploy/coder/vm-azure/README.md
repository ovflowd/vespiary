---
display_name: Vespiary (Azure VM)
description: A Vespiary node on an Azure VM, with its data on a managed disk
icon: /icon/azure.png
tags: [vm, linux, azure, vespiary, agents]
---

# Vespiary on an Azure VM

Each workspace runs [Vespiary](https://github.com/ovflowd/vespiary) on an Ubuntu 24.04 VM. The VM
is rebuilt on every start and deleted on stop; a managed disk mounted at `/home` keeps the data.

```sh
coder templates push vespiary-azure --variable azure_subscription_id=<subscription-id>
```

Its parameters take the providers and models, the owner, projects, the dashboard URL, provider
accounts and chat channels (credentials as ephemeral parameters), and the region, VM size, data disk
size and agent CLIs. Then run `vespiary setup-code` in the workspace's terminal and open the
dashboard: with the workspace's **Vespiary** button if you gave its URL as the dashboard URL
parameter, or at `http://localhost:7700` after `coder port-forward <workspace> --tcp 7700:7700`.

The guide, with what cloud-init sets up and why the `vespiary` user has no `sudo`, is
[docs/deployment/coder.md](https://github.com/ovflowd/vespiary/blob/main/docs/deployment/coder.md).
