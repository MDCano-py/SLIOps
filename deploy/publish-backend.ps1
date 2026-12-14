<#
.SYNOPSIS
  Package and publish a backend SLIOps Next release via S3 + SSM.

.DESCRIPTION
  Builds a versioned backend zip (app + requirements + deploy helpers), uploads to the
  private artifact bucket, and activates it on the target host. Restarts only the
  SLIOps Next API/notify units for that target. Does not modify legacy WOS/PM2,
  AuthBridge, StarMap, n8n, or peer databases.

  Production requires -ApproveProduction and -ApprovedRevision matching git HEAD.
#>
[CmdletBinding()]
param(
    [ValidateSet("staging", "production")]
    [string]$Target = "staging",
    [switch]$ApproveProduction,
    [string]$ApprovedRevision = "",
    [switch]$LocalDryRun,
    [string]$OutDir = "",
    [switch]$SkipMigrate
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib\DeployCommon.ps1")

$repo = Get-RepoRoot
$commit = Get-GitCommit -RepoRoot $repo
if (-not $LocalDryRun -and (git -C $repo status --porcelain)) { throw "Commit and review all changes before publishing." }
if ($Target -ne "staging" -and -not $LocalDryRun) { throw "Production deployment disabled in tonight staging patch; separate production infrastructure acceptance required." }
Assert-Target -Target $Target -ApproveProduction:$ApproveProduction -ApprovedRevision $ApprovedRevision -Commit $commit
$releaseId = New-ReleaseId -Commit $commit
if (-not $OutDir) { $OutDir = Join-Path $repo "deploy\artifacts\backend" }

Write-Host "Building backend release $releaseId (commit=$commit target=$Target)"
$info = Invoke-PythonPackaging -Kind backend -ReleaseId $releaseId -Commit $commit -OutDir $OutDir
$zip = Join-Path $OutDir $info.artifact
Write-Host "Artifact $($info.artifact) sha256=$($info.sha256) files=$($info.file_count)"

if ($LocalDryRun) {
    Invoke-LocalDryRunActivate -Kind backend
    Write-Host "LocalDryRun backend package OK - no live host changes."
    return
}

$cfg = Get-DeployConfig -Target $Target
$s3Uri = "s3://$($cfg.artifactBucket)/$($cfg.artifactPrefix)/backend/$($info.artifact)"
Publish-ArtifactToS3 -LocalPath $zip -S3Uri $s3Uri
$migrate = "0" # Owner migrations are an explicit separate operation.
$approved = if ($Target -eq "production") { $ApprovedRevision } else { "" }
Invoke-SsmRemoteScript -InstanceId $cfg.instanceId -RemoteScript $cfg.remoteBackendScript -Parameters @(
    $Target, $releaseId, $s3Uri, $info.sha256, $approved, $migrate
) -TimeoutSeconds 1800
Write-Host "Backend release $releaseId activated on $Target."
