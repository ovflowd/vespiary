# Windows file satellite

Share folders of a Windows machine with your Vespiary. Use a normal login on Windows 10 or later,
Node.js 26.13 or newer and Windows PowerShell. Copy the Windows command from **Nodes → Add node** on
the primary, or download and inspect the installer, then run it with the primary URL and node token.
**Treat the copied command and shell history as secrets until the machine has joined.**

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.ps1 -OutFile install.ps1
.\install.ps1 -Join https://primary.example.org -Code '<node token>'
$env:Path = "$env:LOCALAPPDATA\Vespiary-bin;$env:Path"
vespiary.cmd doctor
```

The installer verifies the release tarball against SHA256SUMS and its
[build provenance](../security.md#release-verification), installs with npm and starts a
hidden per-user Task Scheduler task called `Vespiary-<username>`. It runs at logon and retries
after failure. Add `%LOCALAPPDATA%\Vespiary-bin` to your user PATH permanently. With the CLI
already installed you can run `vespiary.cmd init --join https://primary.example.org --code -`
and `vespiary.cmd install service --windows` instead. Add `--print` to preview the task XML.

The default home is `%LOCALAPPDATA%\Vespiary`. Keep it private. Set `VESPIARY_HOME` before init
and service installation for a different home. Local admin requests use a named pipe restricted
to your Windows account. The satellite connects outbound to the primary over HTTPS. No Windows
service, admin rights, Defender exclusions or inbound rules are needed.

## Move a legacy home

Upgrades keep an existing `$XDG_DATA_HOME/vespiary` or `~/.local/share/vespiary` unless
`VESPIARY_HOME` overrides it. Run `vespiary.cmd doctor` to see which home is in use.
You can keep using it. To switch to the new default location, follow these steps.

1. Stop the service with `Stop-ScheduledTask -TaskName "Vespiary-$env:USERNAME"`.
   Stop any manually started daemon too.
2. Copy the whole home directory to an unused, private destination. Check that symlinks
   and absolute paths in the copied `config.yaml` still point to the intended files.
3. Set `VESPIARY_HOME` for the CLI with
   `$env:VESPIARY_HOME = "$env:LOCALAPPDATA\Vespiary"`.
   Keep this setting in future shells while the old home remains in place.
4. Reinstall and restart the login service with
   `vespiary.cmd install service --windows --home "$env:VESPIARY_HOME"`.
5. Keep the old directory until `vespiary.cmd doctor` shows the new home and you verify
   that the satellite reconnects to the primary.

## Folders and permissions

Only Files is available. Create private folders and edit `config.yaml` in the home. Use single
quotes for backslashes in YAML.

```yaml
files:
  roots:
    - { name: send, path: 'C:\Users\me\Send', mode: outbox }
    - { name: receive, path: 'C:\Users\me\Receive', mode: inbox }
    - { name: papers, path: 'D:\Papers', mode: read }
```

See [file sharing](../cluster.md#file-sharing) for approvals. Use local absolute drive paths,
avoiding UNC, device paths, reserved names, alternate streams and short names. Use forward slashes
inside relative requests. Long nested paths work within the protocol and filesystem limits.
Use only folders and ancestors you trust. Desktop checks cannot exclude a local writer temporarily
swapping directories. Grant your account read and list access and write access for inboxes in
**Properties → Security**. Run `vespiary.cmd doctor` to check each folder and task registration.

## Restart, update and uninstall

```powershell
$task = "Vespiary-$env:USERNAME"
Stop-ScheduledTask -TaskName $task
Start-ScheduledTask -TaskName $task
```

Restart after config changes. To update by hand, keeping enrollment, download the installer again:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.ps1 -OutFile install.ps1
.\install.ps1 -Update
```

To uninstall, remove the node on the primary (`vespiary nodes rm <node-id>`), which also ends its
token, and run the following. The home and shared folders remain for you to review.

```powershell
Stop-ScheduledTask -TaskName $task
Unregister-ScheduledTask -TaskName $task
npm.cmd uninstall --global --prefix "$env:LOCALAPPDATA\Vespiary-bin" vespiary
```

## Verification

CI tests the generated definitions, folder checks and shares on Windows. Logon, task recovery and
cross-account pipe permissions have not been verified on a real device.
