---
"vespiary": patch
---

Hooks have a network setting. The commands before a push and the repository's pre-push hook have no
network by default. **Network for hooks** in the Git policy (`gitPolicy.hookNetwork`) lets them
reach only the hosts you list (`allowlist`, `gitPolicy.hookHosts`) or everything (`all`). An upgrade
changes nothing: the default is `none`, and a command with `network: true` keeps all traffic.

A satellite applies its own setting as well, so allow the network there too. Update satellites: an
older one gives hooks no network unless the command says `network: true`.
