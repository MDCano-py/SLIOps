<#
.SYNOPSIS
  Package and publish a frontend-only SLIOps Next release via S3 + SSM.

.DESCRIPTION
  Builds a versioned UI zip with checksums and release.manifest.json, uploads to the
  private artifact bucket, and activates it on the EC2 host without restarting the
  backend, notify worker, database or peer services (WOS/AuthBridge/StarMap/n8n).

  Rejects packages that contain backend code, credentials, env files or dumps.
  Production requires -ApproveProduction and -ApprovedRevision matching git HEAD.

.PARAMETER Target
  staging | production

.PARAMETER LocalDryRun
  Build + validate + activate in deploy/.local-dry-run only. No AWS calls.
#>
[CmdletBinding()]
param(
    [ValidateSet("staging", "production")]
    [string]$Target = "staging",
    [switch]$ApproveProduction,
    [string]$ApprovedRevision = "",
    [switch]$LocalDryRun,
    [string]$OutDir = ""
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
if (-not $OutDir) { $OutDir = Join-Path $repo "deploy\artifacts\ui" }

Write-Host "Building UI release $releaseId (commit=$commit target=$Target)"
$info = Invoke-PythonPackaging -Kind ui -ReleaseId $releaseId -Commit $commit -OutDir $OutDir
$zip = Join-Path $OutDir $info.artifact
Write-Host "Artifact $($info.artifact) sha256=$($info.sha256) files=$($info.file_count)"

if ($LocalDryRun) {
    Invoke-LocalDryRunActivate -Kind ui -ArtifactOrRelease $zip -ExpectedSha $info.sha256
    Write-Host "LocalDryRun UI activation OK - no live host changes."
    return
}

$cfg = Get-DeployConfig -Target $Target
$s3Uri = "s3://$($cfg.artifactBucket)/$($cfg.artifactPrefix)/ui/$($info.artifact)"
Publish-ArtifactToS3 -LocalPath $zip -S3Uri $s3Uri
$manifestLocal = Join-Path $OutDir ($info.artifact -replace '\.zip$', '.manifest.json')
if (Test-Path $manifestLocal) {
    Publish-ArtifactToS3 -LocalPath $manifestLocal -S3Uri ($s3Uri -replace '\.zip$', '.manifest.json')
}

Invoke-SsmRemoteScript -InstanceId $cfg.instanceId -RemoteScript $cfg.remoteUiScript -Parameters @(
    $Target, $releaseId, $s3Uri, $info.sha256, $cfg.apiCompat
)
Write-Host "UI release $releaseId activated on $Target (backend not restarted)."
