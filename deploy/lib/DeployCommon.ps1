# Shared helpers for SLIOps Next publish/rollback/status scripts.
# Deployment transport: AWS Systems Manager + private S3. No public upload endpoint.

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-RepoRoot {
    return (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
}

function Get-GitCommit {
    param([string]$RepoRoot)
    Push-Location $RepoRoot
    try {
        $sha = (git rev-parse HEAD).Trim()
        if ($LASTEXITCODE -ne 0 -or -not $sha) { throw "Unable to resolve git commit" }
        return $sha
    }
    finally {
        Pop-Location
    }
}

function New-ReleaseId {
    param([string]$Commit)
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
    $short = $Commit.Substring(0, [Math]::Min(12, $Commit.Length))
    return "${stamp}-${short}"
}

function Assert-Target {
    param(
        [ValidateSet("staging", "production")]
        [string]$Target,
        [switch]$ApproveProduction,
        [string]$ApprovedRevision,
        [string]$Commit
    )
    if ($Target -eq "production") {
        if (-not $ApproveProduction) {
            throw "Production publishing requires -ApproveProduction and an approved source revision."
        }
        if ([string]::IsNullOrWhiteSpace($ApprovedRevision)) {
            throw "Production publishing requires -ApprovedRevision matching the packaged commit."
        }
        if ($ApprovedRevision -ne $Commit) {
            throw "ApprovedRevision '$ApprovedRevision' does not match packaged commit '$Commit'."
        }
    }
}

function Get-DeployConfig {
    param([string]$Target)
    $repo = Get-RepoRoot
    $cfgPath = Join-Path $repo "deploy\deploy-targets.json"
    if (-not (Test-Path $cfgPath)) {
        throw "Missing deploy/deploy-targets.json. Copy from deploy-targets.example.json and fill approved values."
    }
    $all = Get-Content -Raw -Path $cfgPath | ConvertFrom-Json
    $cfg = $all.$Target
    if (-not $cfg) { throw "Target '$Target' not defined in deploy-targets.json" }
    return $cfg
}

function Invoke-PythonPackaging {
    param(
        [Parameter(Mandatory)][ValidateSet("ui", "backend")][string]$Kind,
        [Parameter(Mandatory)][string]$ReleaseId,
        [Parameter(Mandatory)][string]$Commit,
        [Parameter(Mandatory)][string]$OutDir
    )
    $repo = Get-RepoRoot
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $py = Join-Path $repo ".venv\Scripts\python.exe"
    if (-not (Test-Path $py)) { $py = "python" }
    $script = Join-Path $OutDir ("_pack_" + $Kind + ".py")
    @"
from pathlib import Path
import json
from app.deploy_packaging import build_ui_package, build_backend_package
out = Path(r'$OutDir')
if '$Kind' == 'ui':
    info = build_ui_package(release_id='$ReleaseId', commit='$Commit', out_dir=out)
else:
    info = build_backend_package(release_id='$ReleaseId', commit='$Commit', out_dir=out)
print(json.dumps(info))
"@ | Set-Content -Path $script -Encoding ASCII
    try {
        Push-Location $repo
        $env:PYTHONPATH = $repo
        $json = & $py $script
        if ($LASTEXITCODE -ne 0) { throw "Packaging failed for $Kind" }
        return ($json | ConvertFrom-Json)
    }
    finally {
        Pop-Location
        Remove-Item -Force -ErrorAction SilentlyContinue $script
    }
}

function Publish-ArtifactToS3 {
    param(
        [Parameter(Mandatory)][string]$LocalPath,
        [Parameter(Mandatory)][string]$S3Uri
    )
    aws s3 cp $LocalPath $S3Uri --only-show-errors
    if ($LASTEXITCODE -ne 0) { throw "S3 upload failed: $S3Uri" }
}

function Invoke-SsmRemoteScript {
    param(
        [Parameter(Mandatory)][string]$InstanceId,
        [Parameter(Mandatory)][string]$RemoteScript,
        [Parameter(Mandatory)][string[]]$Parameters,
        [int]$TimeoutSeconds = 900
    )
    # Quote every argument, including the empty staging approval parameter.
    function Quote-Bash([string]$Value) {
        $sq = [string][char]39
        $dq = [string][char]34
        return $sq + $Value.Replace($sq, ($sq + $dq + $sq + $dq + $sq)) + $sq
    }
    $argList = @($RemoteScript) + $Parameters
    $joined = ($argList | ForEach-Object { Quote-Bash ([string]$_) }) -join " "
    $command = "bash " + $joined
    $paramPath = Join-Path ([IO.Path]::GetTempPath()) ("sliops-ssm-" + [guid]::NewGuid().ToString() + ".json")
    @{ commands = @($command) } | ConvertTo-Json -Compress | Set-Content -Path $paramPath -Encoding ASCII
    try {
        $out = aws ssm send-command `
            --instance-ids $InstanceId `
            --document-name "AWS-RunShellScript" `
            --comment "sliops-next-deploy" `
            --parameters "file://$paramPath" `
            --timeout-seconds $TimeoutSeconds `
            --output json
        if ($LASTEXITCODE -ne 0) { throw "SSM send-command failed" }
        $cmdId = ($out | ConvertFrom-Json).Command.CommandId
        Write-Host "SSM CommandId=$cmdId"
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        $inv = $null
        do {
            Start-Sleep -Seconds 5
            $inv = aws ssm get-command-invocation --command-id $cmdId --instance-id $InstanceId --output json | ConvertFrom-Json
            if ($inv.Status -in @("Success", "Cancelled", "TimedOut", "Failed")) { break }
        } while ((Get-Date) -lt $deadline)
        if ($null -eq $inv -or $inv.Status -ne "Success") {
            if ($inv) {
                Write-Host $inv.StandardOutputContent
                Write-Host $inv.StandardErrorContent
                throw "SSM command status=$($inv.Status)"
            }
            throw "SSM command timed out waiting for invocation"
        }
        Write-Host $inv.StandardOutputContent
        return $inv
    }
    finally {
        Remove-Item -Force -ErrorAction SilentlyContinue $paramPath
    }
}

function Invoke-LocalDryRunActivate {
    param(
        [Parameter(Mandatory)][ValidateSet("ui", "backend", "rollback-ui")][string]$Kind,
        [string]$ArtifactOrRelease = "",
        [string]$ExpectedSha = "",
        [string]$RollbackReleaseId = ""
    )
    $repo = Get-RepoRoot
    $py = Join-Path $repo ".venv\Scripts\python.exe"
    if (-not (Test-Path $py)) { $py = "python" }
    $sandbox = Join-Path $repo "deploy\.local-dry-run"
    New-Item -ItemType Directory -Force -Path $sandbox | Out-Null
    $shaLiteral = if ($ExpectedSha) { "'$ExpectedSha'" } else { "None" }
    $script = Join-Path $sandbox "_dryrun.py"
    @"
from pathlib import Path
import json
from app.deploy_packaging import extract_and_activate_ui, rollback_ui
sandbox = Path(r'$sandbox')
ui_root = sandbox / 'ui' / 'releases'
ui_root.mkdir(parents=True, exist_ok=True)
if '$Kind' == 'ui':
    m = extract_and_activate_ui(Path(r'$ArtifactOrRelease'), ui_root, expected_sha256=$shaLiteral)
    print(json.dumps({'dry_run':'ui','manifest':m}, indent=2))
elif '$Kind' == 'rollback-ui':
    m = rollback_ui(ui_root, '$RollbackReleaseId')
    print(json.dumps({'dry_run':'rollback-ui','manifest':m}, indent=2))
else:
    print(json.dumps({'dry_run':'backend','note':'package validated; live activate requires SSM'}, indent=2))
"@ | Set-Content -Path $script -Encoding ASCII
    try {
        Push-Location $repo
        $env:PYTHONPATH = $repo
        & $py $script
        if ($LASTEXITCODE -ne 0) { throw "Local dry-run failed" }
    }
    finally {
        Pop-Location
        Remove-Item -Force -ErrorAction SilentlyContinue $script
    }
}
