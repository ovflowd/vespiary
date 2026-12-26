import { mkdir } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { posix, dirname, join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';

/** @import { CommandResult } from '../core/types.d.ts' */
/** @import { CommandContext } from './types.d.ts' */

export const LABEL = 'org.vespiary.satellite';
/** Why a login service is not installed here. */
export const USER_INSTALL =
  'Install from the logged-in user account on the target platform';

/**
 * Name scoped to this login.
 * @returns {string} The Windows scheduled task name.
 */
export const taskName = () => `Vespiary-${userInfo().username}`;

/**
 * @param {string} value - XML text
 * @returns {string} Text safe to embed in an XML element.
 */
const xml = value =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

/**
 * @param {string} value - PowerShell literal
 * @returns {string} A quoted PowerShell argument.
 */
const quote = value =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString('base64')}'))`;

/**
 * @param {{home:string,node:string,entry:string,logs:string,start:boolean}} options - LaunchAgent settings
 * @returns {string} The launchd property list.
 */
export const launchAgent = ({
  home,
  node,
  entry,
  logs,
  start,
}) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entry)}</string><string>daemon</string></array>
<key>EnvironmentVariables</key><dict>
<key>VESPIARY_HOME</key><string>${xml(home)}</string>
<key>PATH</key><string>${xml(posix.dirname(node))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<key>KeepAlive</key><true/>
<key>RunAtLoad</key><${start}/>
<key>StandardOutPath</key><string>${xml(logs)}/daemon.log</string>
<key>StandardErrorPath</key><string>${xml(logs)}/error.log</string>
</dict></plist>
`;

/**
 * @param {{home:string,node:string,entry:string,user:string}} options - Interactive logon task settings
 * @returns {string} The Windows Task Scheduler XML.
 */
export const logonTask = ({ home, node, entry, user }) => {
  const script = `$env:VESPIARY_HOME=${quote(home)}; & (${quote(node)}) (${quote(entry)}) daemon; exit $LASTEXITCODE`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return `<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="User"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings>
<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
<Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
</Settings>
<Actions Context="User"><Exec><Command>%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe</Command>
<Arguments>-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}</Arguments></Exec></Actions>
</Task>
`;
};

/**
 * @param {string[]} args - launchctl arguments
 * @returns {Promise<CommandResult>} The process result, including its exit status.
 */
export const launchctl = args =>
  runCommand('/bin/launchctl', args, { env: process.env, timeoutMs: 15000 });

/**
 * The login agent may be installed but unloaded during migration.
 * @returns {string} The expected property-list path in the current home.
 */
const agentFile = () =>
  join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

/**
 * @param {{windows:boolean,home:string,print:boolean,start:boolean}} options - Service options
 * @returns {Promise<string>} The definition in print mode or the installed service path.
 */
export const desktopService = async ({ windows, home, print, start }) => {
  const library = join(homedir(), 'Library');
  const logs = join(library, 'Logs', 'Vespiary');
  const file = agentFile();
  const settings = { home, node: process.execPath, entry: CLI_ENTRY };
  const user = [
    process.env.USERDOMAIN,
    process.env.USERNAME || userInfo().username,
  ]
    .filter(Boolean)
    .join('\\');
  const definition = windows
    ? logonTask({ ...settings, user })
    : launchAgent({ ...settings, logs, start });
  if (print) {
    return definition;
  }
  if (
    process.platform !== (windows ? 'win32' : 'darwin') ||
    process.getuid?.() === 0
  ) {
    throw invalid(USER_INSTALL);
  }
  if (windows) {
    return registerTask(definition, start);
  }
  await mkdir(logs, { recursive: true, mode: 0o700 });
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, definition, { mode: 0o600 });
  const domain = `gui/${process.getuid?.()}`;
  await launchctl(['bootout', `${domain}/${LABEL}`]);
  if (start) {
    const result = await launchctl(['bootstrap', domain, file]);
    if (result.code !== 0) {
      throw invalid(result.stderr || 'LaunchAgent bootstrap failed');
    }
  }
  return file;
};

/**
 * @param {string} definition - Task XML
 * @param {boolean} start - Start now
 * @returns {Promise<string>} The registered task name.
 */
const registerTask = async (definition, start) => {
  const result = await runCommand(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop'; Register-ScheduledTask -TaskName $env:VSP_TASK -Xml $env:VSP_XML -Force${start ? '; Start-ScheduledTask -TaskName $env:VSP_TASK' : ''}`,
    ],
    {
      env: { ...process.env, VSP_TASK: taskName(), VSP_XML: definition },
      timeoutMs: 30000,
    }
  );
  if (result.code !== 0) {
    throw invalid(result.stderr || result.error || 'Task registration failed');
  }
  return taskName();
};
/**
 * @param {CommandContext} ctx - Command options and output
 * @param {string} home - Data directory
 */
export const installDesktop = async (ctx, home) => {
  const { opts } = ctx;
  if (
    (opts.launchd && opts.windows) ||
    opts.systemdSystem ||
    opts.systemdUser ||
    opts.user ||
    opts.config ||
    opts.print === 'socket'
  ) {
    throw invalid(
      'Choose one per-user service with the default config in its home'
    );
  }
  const service = await desktopService({
    windows: Boolean(opts.windows),
    print: Boolean(opts.print),
    start: opts.start,
    home,
  });
  ctx.out.result({ service }, data => ctx.out.line(data.service));
};
