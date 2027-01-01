[CmdletBinding()]
param(
    [string]$Join,
    [string]$Code = $env:VESPIARY_NODE_TOKEN,
    [string]$Name,
    [switch]$Update
)
$ErrorActionPreference = 'Stop'
if (!$Update -and (!$Join -or !$Code)) { throw 'Supply -Join and -Code or set VESPIARY_NODE_TOKEN for -Join' }
if ([version](node -p process.versions.node) -lt [version]'26.13.0') { throw 'Nothing was changed. Install Node.js 26.13 or newer and run this again' }
$prefix = Join-Path $env:LOCALAPPDATA 'Vespiary-bin'
$work = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$base = 'https://github.com/ovflowd/vespiary/releases'
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $sums = Join-Path $work 'SHA256SUMS'
    Invoke-WebRequest -UseBasicParsing "$base/latest/download/SHA256SUMS" -OutFile $sums
    if ((Get-Content $sums -Raw) -notmatch '(?m)^([a-f0-9]{64})  (vespiary-([0-9][0-9a-z.+-]*)\.tgz)\r?$') { throw 'Missing release checksum' }
    $expected, $file, $version = $Matches[1], $Matches[2], $Matches[3]
    $package = Join-Path $work $file
    Invoke-WebRequest -UseBasicParsing "$base/download/v$version/$file" -OutFile $package
    if ((Get-FileHash $package -Algorithm SHA256).Hash -ne $expected) { throw 'Release checksum mismatch' }
    if ($Update) { Stop-ScheduledTask -TaskName "Vespiary-$env:USERNAME" }
    npm.cmd install --global --prefix $prefix --no-fund --no-audit $package
    if ($LASTEXITCODE) { throw 'npm install failed' }
    $cli = Join-Path $prefix 'node_modules\vespiary\bin\vespiary.mjs'
    if (!$Update) {
        $env:VESPIARY_NODE_TOKEN = $Code
        try {
            $nameArgs = @()
            if ($Name) { $nameArgs = @('--node-name', $Name) }
            node $cli init --non-interactive --join $Join --code env:VESPIARY_NODE_TOKEN @nameArgs --capabilities files
            if ($LASTEXITCODE) { throw 'Enrolment failed' }
        } finally { Remove-Item Env:VESPIARY_NODE_TOKEN }
    }
    node $cli install service --windows
    if ($LASTEXITCODE) { throw 'Task registration failed' }
    Write-Output "Add $prefix to your user PATH to run vespiary.cmd"
} finally { Remove-Item -LiteralPath $work -Recurse -Force }
