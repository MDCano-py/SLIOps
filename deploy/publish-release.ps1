<#
.SYNOPSIS
  Full-application release: backend then UI, same source revision.
#>
[CmdletBinding()]
param(
    [ValidateSet("staging", "production")]
    [string]$Target = "staging",
    [switch]$ApproveProduction,
    [string]$ApprovedRevision = "",
    [switch]$LocalDryRun,
    [switch]$SkipMigrate
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ui = Join-Path $PSScriptRoot "publish-ui.ps1"
$be = Join-Path $PSScriptRoot "publish-backend.ps1"

$common = @{
    Target = $Target
    ApproveProduction = $ApproveProduction
    ApprovedRevision = $ApprovedRevision
    LocalDryRun = $LocalDryRun
}

Write-Host "=== Full release: backend ==="
& $be @common -SkipMigrate:$SkipMigrate
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "Backend publish failed" }

Write-Host "=== Full release: UI ==="
& $ui @common
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "UI publish failed" }

Write-Host "Full release completed for $Target."
