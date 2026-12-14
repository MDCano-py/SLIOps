[CmdletBinding()]
param([ValidateSet('admin','sup','op','op2','op3','op4','employee','employee2','review','ap','legal')][string]$Role = 'admin')
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
    $python = Join-Path $repo '.venv\Scripts\python.exe'
    if (-not (Test-Path $python)) { throw 'Create .venv and install requirements-dev.txt first.' }
    & $python -m tests.local_preview --role $Role
    if ($LASTEXITCODE -ne 0) { throw 'Local preview failed.' }
} finally { Pop-Location }
