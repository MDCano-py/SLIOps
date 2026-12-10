# Test report: SLIOps unified build (2.2)

**Run date:** 2026-12-09 (America/Chicago). The raw logs are in this folder: `TEST-RESULTS-SQLITE.txt`, `TEST-RESULTS-POSTGRESQL.txt` and `TEST-RESULTS-BROWSER.txt`.

**What these results mean:** they show the automated behaviour described below in an isolated authoring environment. They are **not** production acceptance. Real SSO, Appgate, S3, ClamAV, MaintainX, SMTP/Teams, production-scale data and employee workflow acceptance were not tested (see the Limits section).

## Environment

| Component | Version |
|---|---|
| Python | 3.13.18 |
| FastAPI / psycopg / psycopg-pool | 0.128.2 / 3.2.10 / 3.2.6 (as pinned in `requirements.txt`) |
| PostgreSQL | 16.15, local disposable cluster, database `sliops_test` |
| SQLite | Python stdlib (test constructor only; production refuses SQLite) |
| Browser | Chromium (Chrome for Testing 158) through Playwright, browser time zone Asia/Tokyo |

## Results

| Suite | File | Tests | SQLite | PostgreSQL 16 |
|---|---|---|---|---|
| Core workflows (original seven scenarios) | `test_core.py` | 7 | 7 pass | 7 pass |
| Review findings, data layer, concurrency | `test_findings.py` | 28 | 24 pass, 4 skipped (PostgreSQL-only) | 28 pass |
| Ported Corrective features and merge regressions | `test_merged.py` | 22 | 21 pass, 1 skipped (PostgreSQL-only) | 22 pass |
| Schema upgrades (2.0 clean, 2.1, 2.0 Corrective) | `test_migration.py` | 3 | 3 pass | 3 pass |
| Security regressions | `test_security.py` | 8 | 8 pass | 8 pass |
| **Total** | | **68** | **63 pass, 5 skipped** | **68 / 68 pass** |
| Browser end to end (production CSP) | `browser_smoke.py` | 11 checks | — | 11 / 11 pass, no page errors, no CSP violations |

The browser test was run several times during development; the final run is the recorded log.

### Concurrency (PostgreSQL, real threads)

| Test | Proves |
|---|---|
| `test_unrelated_writes_do_not_wait_on_each_other` | While one record is row-locked, a write to another record completes in under 1 s. There is no global lock. |
| `test_concurrent_edits_of_same_revision_only_one_wins` | 6 concurrent edits of the same revision: exactly 1 succeeds, 5 get 409, and one revision is written. |
| `test_concurrent_overlapping_shift_publications` | 4 concurrent overlapping publications: exactly 1 succeeds. |
| `test_concurrent_duplicate_submission` | 4 concurrent submits with one idempotency key produce a single record. |
| `test_contributors_save_different_sections_concurrently` | 3 vendor contributors saving different sections at the same time all succeed. Section versions and the case revision are consistent. |
| `test_delivery_runs_outside_database_transactions` | While "sending", another session can take `FOR UPDATE NOWAIT` on the outbox row, so the worker holds no lock during network I/O. |

### Browser checks (`TEST-RESULTS-BROWSER.txt`)

1. Boot with ES modules under the production CSP.
2. Navigation to all 11 destinations.
3. All three appearance modes.
4. Shift Log entered in Central time from a Tokyo browser, linked to a MaintainX asset inherited by the site.
5. Mandatory notice arriving inside an open handover editor; the editor content is preserved and acknowledged inline.
6. Handover autosave: edits typed during a save are queued, submit flushes them, and exactly one record results.
7. Schedule CSV upload, preview, atomic publish, and month grid.
8. Structured vendor section autosave (text and select fields).
9. MaintainX discovery and the filtered Audit Explorer.
10. Workspace refresh after an external change, with no click.
11. A second identity (receiving operator) acknowledges the incoming handover.

## Defects found and fixed during the merge

| # | Defect | Origin | Fix | Regression test |
|---|---|---|---|---|
| D-1 | Saving one vendor section returned 409 for a contributor editing a different section | 2.1 (reported by the comparison) | Per-section versions checked under a row lock | `test_vendor_contributors_edit_different_sections_without_conflict`, `test_contributors_save_different_sections_concurrently` |
| D-2 | The notification worker held a database transaction open during SMTP/Teams calls | 2.1 (reported by the comparison) | Claim with a lease, commit, send, record | `test_delivery_runs_outside_database_transactions`, `test_expired_claim_is_retried` |
| D-3 | The timestamp event feed could skip events committed out of order | 2.1 (reported by the comparison) | Per-consumer receipts from Corrective | `test_late_commit_is_not_skipped` |
| D-4 | A reused idempotency key with *different* content replayed the old response | 2.1 | Request hash stored; a mismatch returns 409 | `test_payload_aware` |
| D-5 | Strict site scoping hid recent site history from operators coming on shift | Corrective (shift continuity) | Configurable look-back (U-01) | `test_incoming_operator_reads_recent_site_history` |
| D-6 | Corrective's PostgreSQL immutability test expected an SQLite-specific exception | Corrective test portability | Engine-neutral assertion | `test_shift_log_history_export` |
| D-7 | A delayed vendor autosave threw a page error after its dialog had been replaced, because it read inputs by global id | Found by the browser test during the merge | Inputs are read from the section's own container | Browser run: no page errors |
| D-8 | Direct edits to the mutable `records` table could drift from history without detection | Both builds | `verify_integrity` + `python -m app.manage verify` | `test_history_tampering_is_detected` |
| D-9 | The PostgreSQL test reset would drop any database it was pointed at | 2.1 (warning in the comparison) | The harness refuses database names without "test" | Manual check (refusal message) |
| D-10 | Closed records had no correction path | 2.1 | Audited reopen with reason and configured roles | `test_audited_reopen_by_authorized_roles` |
| D-11 | Coverage applications accepted after the shift had changed | 2.1 | Stale check from Corrective | `test_stale_coverage_cannot_be_applied_for` |

## Limits: what was **not** tested

- Real AuthBridge OIDC, Appgate, directory role mapping, session revocation (U-15).
- Real S3 storage and ClamAV scanning. Tests use a local object directory with scanning bypassed.
- The live MaintainX API (it was simulated with an HTTP mock transport and recorded snapshots), and SMTP/Teams delivery (simulated adapters).
- Production-scale data volume and load (U-21); network loss mid-autosave beyond the retry logic; multiple browsers editing at once in the UI (concurrency is covered at the API level).
- Accessibility audit, mobile layouts, and print layout of generated PDFs.
- Dependency vulnerability scanning; a penetration test or Cyber review.
- Acceptance by real employees of operational workflows.

**Disposition: isolated staging only.** Passing these tests is necessary but not sufficient for employee use.
