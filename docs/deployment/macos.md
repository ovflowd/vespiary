# macOS file satellite

Share folders of a Mac with your Vespiary. Use a normal login account and Node.js 26.13 or newer on
PATH; Homebrew is fine. In **Nodes → Add node** on the primary, copy the Mac command. It installs the
checked GitHub release under `~/.local`, enrolls the Mac and starts a LaunchAgent. Add `~/.local/bin`
to PATH. The satellite opens an outbound HTTPS tunnel, so you need no firewall rule or root
account.

## Install and start

To do the steps separately, use the primary URL and enter its node token at the prompt.

```sh
curl -fsSLo install.sh https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh
sh install.sh --prefix "$HOME/.local" --no-init
export PATH="$HOME/.local/bin:$PATH"
vespiary init --join https://primary.example.org --code -
vespiary install service --launchd
vespiary doctor
```

The service runs as you while logged in. launchd keeps it running. The plist lives at
`~/Library/LaunchAgents/org.vespiary.satellite.plist`. Inspect it with
`vespiary install service --launchd --print`. Logs go to `~/Library/Logs/Vespiary`.
The default home is `~/Library/Application Support/Vespiary`, including `config.yaml` and the
owner-only Unix socket `run/vespiary.sock` (0600). Set `VESPIARY_HOME` before init and installation
to override it. Keep the path short enough for a Unix socket.

## Move a legacy home

Upgrades keep an existing `$XDG_DATA_HOME/vespiary` or `~/.local/share/vespiary` unless
`VESPIARY_HOME` overrides it. Run `vespiary doctor` to see which home is in use.
You can keep using it. To switch to the new default location, follow these steps.

1. Stop the service with `launchctl bootout "gui/$(id -u)/org.vespiary.satellite"`.
   Stop any manually started daemon too.
2. Copy the whole home directory to an unused, private destination. Check that symlinks
   and absolute paths in the copied `config.yaml` still point to the intended files.
3. Set `VESPIARY_HOME` for the CLI with
   `export VESPIARY_HOME="$HOME/Library/Application Support/Vespiary"`.
   Keep this setting in future shells while the old home remains in place.
4. Reinstall and restart the login service with
   `vespiary install service --launchd --home "$VESPIARY_HOME"`.
5. Keep the old directory until `vespiary doctor` shows the new home and you verify
   that the satellite reconnects to the primary.

## Folders and permissions

Only Files starts enabled. Create private folders and add the [files section](../cluster.md#file-sharing)
to your config. Choose outbox for automatic fetch, read for approval and inbox for new drops.
Only use local trees whose contents and ancestors you trust. Desktop directory checks cannot
exclude a local writer temporarily swapping a directory during access. Never share a tree writable
by untrusted software or other users.

Run `vespiary doctor` to check the agent and each folder. It uses the running daemon for
folder checks when available and falls back to the shell. Terminal and the background Node process
can have different privacy grants. For Desktop, Documents, Downloads and removable volumes, accept
the folder prompt or enable the affected location for Node in **System Settings → Privacy &
Security → Files and Folders**. Prefer moving the share to an unprotected private folder. If
necessary, under **Full Disk Access** add the Node executable shown by doctor with **+** and
**Command-Shift-G**. This gives every script using that executable broad access. Restart after
permission or config changes with `launchctl kickstart -k "gui/$(id -u)/org.vespiary.satellite"`
and try listing the share from the primary.

## Update and uninstall

Update by hand. Keep `--prefix`, or a Homebrew Node.js gets a second copy that the service does not
run.

```sh
launchctl bootout "gui/$(id -u)/org.vespiary.satellite"
curl -fsSLo install.sh https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh
sh install.sh --prefix "$HOME/.local" --no-init
vespiary install service --launchd
```

Run `vespiary install service --launchd` again after changing the Node.js executable too.

To uninstall, stop as above, remove the plist and run
`npm uninstall --global --prefix "$HOME/.local" vespiary`. On the primary, remove the node
(`vespiary nodes rm <node-id>`), which also ends its token. State, logs and shared folders remain.
Review them before deleting any data.

## Verification

CI tests the generated definitions, folder checks and shares on macOS. Login persistence and privacy
prompts have not been verified on a real Mac.
