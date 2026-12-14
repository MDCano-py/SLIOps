<#
.SYNOPSIS
  Roll UI current pointer back to a previous versioned release without restarting backend.
#>
[CmdletBinding()]
param(
    [ValidateSet("staging", "production")]
    [string]$Target = "staging",
    [Parameter(Mandatory)]
    [string]$ReleaseId,
    [switch]$ApproveProduction,
    [string]$ApprovedRevision = "",
    [switch]$LocalDryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib\DeployCommon.ps1")

$repo = Get-RepoRoot
if ($Target -ne "staging" -and -not $LocalDryRun) { throw "Production rollback requires separate accepted deployment infrastructure." }
$commit = Get-GitCommit -RepoRoot $repo
if ($Target -eq "production") {
    Assert-Target -Target $Target -ApproveProduction:$ApproveProduction -ApprovedRevision $ApprovedRevision -Commit $commit
}

if ($LocalDryRun) {
    Invoke-LocalDryRunActivate -Kind rollback-ui -RollbackReleaseId $ReleaseId
    Write-Host "LocalDryRun UI rollback to $ReleaseId OK."
    return
}

$cfg = Get-DeployConfig -Target $Target
Invoke-SsmRemoteScript -InstanceId $cfg.instanceId -RemoteScript $cfg.remoteRollbackUiScript -Parameters @(
    $Target, $ReleaseId
)
Write-Host "UI rolled back to $ReleaseId on $Target (backend unchanged)."
