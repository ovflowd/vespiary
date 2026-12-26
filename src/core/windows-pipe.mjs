import { createHash } from 'node:crypto';

import { invalid } from './errors.mjs';
import { runCommand } from './process.mjs';

/**
 * @param {string} path - Configured socket location
 * @returns {string} The daemon endpoint, using a stable named pipe on Windows.
 */
export const adminEndpoint = path =>
  process.platform === 'win32' && !path.startsWith('\\\\.\\pipe\\')
    ? `\\\\.\\pipe\\vespiary-${createHash('sha256')
        .update(path.toLowerCase())
        .digest('hex')}`
    : path;

// Node exposes only the switches that grant *everyone* access. Replace
// the token's default DACL before admitting any HTTP connection.
const restrict = `
$ErrorActionPreference='Stop'
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $env:VSP_PIPE, [IO.Pipes.PipeAccessRights]::FullControl, [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
try {
  $pipe.Connect(3000)
  $acl=$pipe.GetAccessControl()
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($ace in $acl.Access) { $acl.RemoveAccessRuleSpecific($ace) }
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid,'FullControl','Allow'))
  $pipe.SetAccessControl($acl)
} finally { $pipe.Dispose() }
`;

/** @param {string} path - Listening pipe */
export const restrictPipe = async path => {
  const result = await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', restrict],
    { env: { ...process.env, VSP_PIPE: path.slice(9) }, timeoutMs: 15000 }
  );
  if (result.code !== 0) {
    throw invalid(result.stderr || 'Cannot restrict the admin pipe');
  }
};
