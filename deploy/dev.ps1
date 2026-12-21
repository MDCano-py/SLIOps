[CmdletBinding()]
param([ValidateSet('admin','sup','op','op2','op3','op4','employee','employee2','review','ap','legal')][string]$Role = 'admin', [switch]$Watch, [switch]$OpsFixture)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
    $python = Join-Path $repo '.venv\Scripts\python.exe'
    if (-not (Test-Path $python)) { throw 'Create .venv and install requirements-dev.txt first.' }
    $previewArgs = @('-m', 'tests.local_preview', '--role', $Role)
    if ($Watch) { $previewArgs += '--watch' }
    if ($OpsFixture) { $previewArgs += '--ops-fixture' }
    & $python @previewArgs
    if ($LASTEXITCODE -ne 0) { throw 'Local preview failed.' }
} finally { Pop-Location }
