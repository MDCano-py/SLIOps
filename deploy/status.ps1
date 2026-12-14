<#
.SYNOPSIS
  Read-only release/health snapshot for staging or production (StarMap-compatible JSON).

.DESCRIPTION
  LocalDryRun returns packaging/health shape from this workspace without touching EC2.
  Live mode uses SSM to run deploy/remote/status.sh on the approved instance.
#>
[CmdletBinding()]
param(
    [ValidateSet("staging", "production")]
    [string]$Target = "staging",
    [switch]$LocalDryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib\DeployCommon.ps1")

$repo = Get-RepoRoot

if ($LocalDryRun) {
    $py = Join-Path $repo ".venv\Scripts\python.exe"
    if (-not (Test-Path $py)) { $py = "python" }
    $script = Join-Path $repo "deploy\.local-dry-run\_status.py"
    New-Item -ItemType Directory -Force -Path (Split-Path $script) | Out-Null
    @"
import json, os
from pathlib import Path
from app.release_info import API_COMPAT_VERSION, public_release_status, schema_version
sandbox = Path(r'$repo') / 'deploy' / '.local-dry-run' / 'ui' / 'releases' / 'current'
if sandbox.is_dir():
    os.environ['SLIOPS_UI_ROOT'] = str(sandbox)
print(json.dumps({
    'target': '$Target',
    'mode': 'local-dry-run',
    'api_compat': API_COMPAT_VERSION,
    'schema_version': schema_version(),
    'release': public_release_status(db_ok=True, services={'api': 'local', 'logistics': 'disabled'}),
    'note': 'Live peer service status requires SSM against the EC2 host. Port 3012 proposed for SLIOps Next.',
    'logistics': 'disabled',
}, indent=2, sort_keys=True))
"@ | Set-Content -Path $script -Encoding ASCII
    try {
        Push-Location $repo
        $env:PYTHONPATH = $repo
        & $py $script
    }
    finally {
        Pop-Location
        Remove-Item -Force -ErrorAction SilentlyContinue $script
    }
    return
}

$cfg = Get-DeployConfig -Target $Target
Invoke-SsmRemoteScript -InstanceId $cfg.instanceId -RemoteScript $cfg.remoteStatusScript -Parameters @($Target) -TimeoutSeconds 120
