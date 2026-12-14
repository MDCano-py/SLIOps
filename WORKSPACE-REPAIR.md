# SLIOps workspace update

This update extends the audited Tonight package based on b49375a. It includes the earlier Tonight fixes. The code runs in the existing Python and PostgreSQL application. The UI and backend use compatibility version 2 and belong together. No new database migration is needed for this update. No live environment was changed.

## Try it on Windows

Use one of these paths.

- For the full ZIP, extract the archive into a new folder and open PowerShell inside `sliops-next`. Skip the older Tonight patch.
- For an existing checkout that already contains the audited Tonight changes, open PowerShell at the repository root. Run the following check and apply the incremental patch. If the check fails, the tree differs from the expected base. Use the separate ZIP for preview and reconcile the differences before changing the checkout.

```powershell
$patch = Join-Path $HOME "Downloads\SLIOps-After-Tonight.patch"
git status --short
git apply --check --ignore-space-change "$patch"
if ($LASTEXITCODE -eq 0) { git apply --ignore-space-change "$patch" }
```

From the updated root, close any earlier preview first. Use the existing virtual environment if available.

```powershell
if (!(Test-Path .\.venv\Scripts\python.exe)) { py -3.12 -m venv .venv }
$py = ".\.venv\Scripts\python.exe"
& $py -m pip install -r requirements-dev.txt
& $py -m playwright install chromium
.\deploy\dev.ps1 -Role admin
```

The `sliops.test` preview runs in an isolated Chromium window using synthetic accounts and four test locations. Refreshing that tab keeps the preview running. Closing the preview ends the temporary database. Each preview starts fresh. Use fictional entries only. This environment deliberately ignores live credentials.

## What to check

| Where | Expected behavior |
| --- | --- |
| Forms | Search the form catalog, continue saved drafts and check submissions. Safe Work Permit, JSA Full, JSA Lite and Bill of Lading are visible. A reference lets you try the fields in that tab. Only approved, published revisions support operational submission. |
| Forms → Manage safety forms | A High Administrator can load recovered drafts, inspect the fields and required roles and record the owner approval reference when authorized. Reimporting the same active draft or published definition reuses it. |
| Requests → Request vendor | Sections 1 and 5 remain one group. The requester is preselected and can choose someone else. Four distinct contributors, an authorized reviewer and a separate AP approver are the default. Requesters and contributors cannot approve the case. |
| Control Room → Ops Calendar | View shifts, scheduled duties, tasks and events on a shared Central time calendar. Choose a date to see the day. Supervisors can create a shift with +. A shift begins at its published start time. Crew members can request coverage for an eligible future shift through the Job Board. |
| Control Room → Handovers | Supervisors can create a shift directly when one is missing. Publication still requires three qualified operators with distinct site assignments by default. Operators can open their schedule and the Job Board. |
| Schedule | Download the Excel template or open Import schedule for CSV and Excel. Use the current employee and site lists, one row per employee and site, then validate and preview before publishing. The Directory sheet contains internal employee information. |
| Administration | Edit roles using checkboxes. The regular employee form keeps existing sign-in links. When company sign-in is required, an unlinked employee stays disabled until IT links the verified account and enables access. |
| Start Center | Search help and follow links for daily work, requests, signatures and role-specific setup. Data & Reports no longer includes the integration configuration panel. |

## Saving and attribution

A timestamped Saved indicator means the server accepted the draft. Open My Work → My drafts or Forms → My drafts. Drafts do not publish shifts, notify task assignees, issue permits or sign documents. Draft access follows the existing record rules, including supervisor access to operational drafts.

Shift Log, handovers, request forms, published safety form revisions and Control Room record editors queue draft saves. Staffing and other incomplete entries that cannot yet meet the server's validation rules stay in the tab. Vendor section edits save independently to the server. Wait for their save confirmation before leaving. Sensitive vendor section values have no browser recovery copy.

After an accidental refresh, open Home or My Work → Continue in this tab. Choose Resume. A newer server revision will take priority over stale edits. The browser buffer is account-specific, needs session storage and expires after eight hours. Sign-out clears it. Closing the tab can lose it. A browser warning indicates a pending save or unavailable storage.

The server records the signed-in account and preserves the original preparer's display name on new records and uploaded documents. Submission and revision history identify later actors. Signatures still require explicit consent. The PDF editor can restore the title, signers and positions in the same tab. Reselect the identical original PDF to continue. The app checks its file hash and does not keep PDF bytes or signature consent in session storage.

## Connect approved MaintainX sites

1. In the intended server environment, IT sets `MAINTAINX_API_KEY` using protected configuration. Set `MAINTAINX_ORG_ID` for a multi-organization token. Confirm read access to locations, assets and work orders.
2. Run `python -m app.manage maintainx-sync` in the configured application environment. The included `sliops-v2-maintainx.timer` can refresh hourly when installed and enabled. A failed fetch leaves the last completed snapshot in place.
3. In Administration → Locations → MaintainX discovery, review the location hierarchy and choose Link site for each site boundary. Match an existing site or create a new site. Check the location before confirming. Children inherit their nearest mapped parent. Map a child separately only when it represents a different operational site.
4. Reopen Site & asset history or Shift Log. Pick a site and confirm that the expected unit and equipment paths appear. New sites require review. Existing links refresh equipment with the next successful sync. SLIOps owns staff, role and vendor contributor selections. The sync reads MaintainX without writing back.

[MaintainX REST API reference](https://maintainx.dev/)

## Local verification

- PostgreSQL passed all 159 tests. SQLite passed 154 and skipped the five PostgreSQL-only cases.
- Chromium passed `tests.browser_smoke`, `tests.browser_features`, `tests.browser_release` and `tests.browser_workspace`. Coverage includes immediate refresh, interrupted autosave, three themes, mobile form layout, shift publication, overnight times, XLSX download and import, vendor ownership, site mapping, and PDF recovery.
- The six-page report from the review rendered on all pages. Preparation with a test assignment retained the original PDF bytes. The disposable fixture used local test storage. No signature was applied to the report.
- Ruff, ESLint, Prettier, pip dependency checks, pip-audit and npm audit passed locally. Use `bash deploy/test-all.sh` in the prepared development environment. PostgreSQL tests require a dedicated disposable local test cluster.
- Live company sign-in, MaintainX access, enterprise malware scanning, storage and delivery services still need environment validation. The Windows preview fallback was exercised on Linux. This update grants no HSE, transport, legal or production approval. Keep existing staging and release controls in place.
