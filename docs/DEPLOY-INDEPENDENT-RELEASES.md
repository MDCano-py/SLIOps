# Independent UI / backend / full releases (SLIOps Next)

Coexists on the Streamline EC2 host with legacy WOS (3010/PM2), AuthBridge (4100), StarMap V2 (4317/systemd), n8n (5678) and Nginx. SLIOps Next API remains loopback **3012**. Do not modify the live host until explicitly authorized.

## Release kinds

| Script | Effect |
|---|---|
| `deploy/publish-ui.ps1` | Versioned UI under `/opt/sliops-ui-{target}/releases/{id}`; atomic `current`; Nginx reload only |
| `deploy/publish-backend.ps1` | Versioned backend under `/opt/sliops-v2-{target}/releases/{id}`; migrate; restart SLIOps Next units only |
| `deploy/publish-release.ps1` | Backend then UI from the same git commit |
| `deploy/rollback-ui.ps1` | Point UI `current` at a prior release; no backend restart |
| `deploy/status.ps1` | Read-only JSON (frontend release, backend commit, schema version, service health) |

Transport: private S3 artifact upload + AWS Systems Manager `AWS-RunShellScript`. No public upload endpoint. No additional unrestricted SSH.

## Targets

Copy `deploy/deploy-targets.example.json` → `deploy/deploy-targets.json` (gitignored) with the approved instance id, bucket and remote script paths.

- **staging** — default; no approval switches required beyond operator authorization to run the script.
- **production** — requires `-ApproveProduction` and `-ApprovedRevision <git sha>` matching the packaged commit.

## Local validation (required before live publish)

```powershell
.\deploy\publish-ui.ps1 -Target staging -LocalDryRun
.\deploy\publish-backend.ps1 -Target staging -LocalDryRun
.\deploy\publish-release.ps1 -Target staging -LocalDryRun
.\deploy\status.ps1 -Target staging -LocalDryRun
python -m unittest tests.test_deploy_packaging -v
```

## Same-origin and compatibility

- Nginx serves versioned `/assets/releases/{id}/…` with immutable cache; HTML and `/external/sign` from UI `current`; all `/api`, `/auth`, `/health`, documents proxy to 3012.
- UI packages rewrite asset URLs, embed `release.manifest.json` + SHA-256 sidecar, and are rejected if they contain backend code, credentials, env files or dumps.
- UI `api_compat_required` must match backend `API_COMPAT_VERSION` major (`app/release_info.py`).
- `/health` and `/api/release` expose non-sensitive StarMap-collectible metadata.

## Host prep (authorized change window only)

1. Confirm peers still bound as observed (3010, 4100, 4317, 5678, 80/443) and that **3012** is free for SLIOps Next.
2. Install `deploy/nginx-sliops-next.example.conf` into the **dedicated** vhost only; `nginx -t` then reload.
3. Set `SLIOPS_UI_ROOT=/opt/sliops-ui-staging/current` and optional `SLIOPS_UI_RELEASES=/opt/sliops-ui-staging/releases` in the protected env file.
4. Keep AuthBridge client, Appgate route, dedicated DB `sliops_v2_staging`, S3 prefix, Poppler and malware scanner unchanged except for SLIOps Next wiring.

Logistics remains disabled. Operational release gates in `docs/handoff/RELEASE-GATE.md` still apply.
