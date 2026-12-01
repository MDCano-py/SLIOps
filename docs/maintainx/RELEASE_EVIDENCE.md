# Release Evidence — Final Functional Reconciliation

## 1. Branch and SHA

- **Branch:** `integration/wos-maintainx-operational-intelligence`
- **Tip SHA:** `a4020a78ae797adbd36157cedb839984d7195fec`
- **Base lineage:** `3a9f46e9` → MaintainX OI → Control Room parity → this reconciliation

## 2. Changed-file inventory

See `git show --stat HEAD` after commit. Expected areas:

- Control Room structured handover (mig 029, parity, store, routes, UI)
- GET `/current` read-only hardening
- migrate.js atomicity strip
- integration claim watermark
- schedule directory verification
- duplicate DOM id fix
- Vendor portal + `/api/vendor-portal` allowlisted adapter
- Vendor bridge public/private adapters + e2e
- IaC proposal under `deploy/vendor-portal-iac/`
- Disposition register + this evidence doc

## 3. Pending migrations and transaction behavior

| Migration | Purpose | Transaction |
|---|---|---|
| 025 | MaintainX inventory | File BEGIN/COMMIT stripped by migrate.js; runner wraps DDL + `schema_migrations` atomically |
| 026 | CR feature parity tables | Same |
| 027 | CR ack/period/SOP categories | Same |
| 028 | vendor_external_submissions | Same |
| 029 | handover WO + unit condition rows | Same |

**Not applied** to live PostgreSQL in this pass.

## 4. A01–A42 disposition

See `docs/maintainx/A01_A42_DISPOSITION_REGISTER.md`.  
Source file `SLIOps-33fb7ad-Source-Audit.md` was not found; register is reconstructed with verified evidence.

## 5. Shift Log parity matrix

`docs/control-room/SHIFT_LOG_FEATURE_PARITY_MATRIX.md` — all 39 capabilities Implemented except noted visual/optional gaps; #15 and #21 completed as structured rows.

## 6. PostgreSQL regression results

| Suite | Result |
|---|---|
| Live PG HTTP control-room suite | **Not executed** (no live DB) |
| Offline shift-lifecycle (memory) | PASS |
| Offline handover-structured | PASS |
| Claim watermark / migrate strip | Code review PASS |

## 7. Browser interaction results

Isolated browser testing with test-only fixtures was **not executed** in this environment (no Appgate session, no provisioned stations, and instructions forbid deploying fake users/stations/inventory).

Screenshots alone are not acceptance. Checklist remains in `docs/control-room/SCREENSHOTS.md`.

## 8. Vendor bridge acceptance

```text
node scripts/security/vendor-bridge-acceptance-test.js  → PASS
node scripts/security/vendor-bridge-e2e-test.js         → PASS
```

External Appgate-free portal acceptance is **not claimed**.

## 9. Internal employee deployment instructions

1. Deploy employee Hub artifact behind Appgate as today (`operations.streamlinescada.com`).
2. Apply migrations 025–029 via `scripts/db/migrate.js` against WOS Postgres.
3. Set `INTEGRATION_CLAIM_WATERMARK` (default already in code) and leave `INTEGRATION_CLAIM_HISTORICAL` unset.
4. Smoke Control Room: start shift, quick entry, board categories, structured handover, print.
5. **Do not** require vendor CloudFront/API for this release.

## 10. External vendor deployment instructions (separate)

1. Cyber applies `deploy/vendor-portal-iac/` after review (DNS, ACM, CloudFront, API GW, Lambda, DynamoDB, SQS, quarantine S3, WAF).
2. Publish `vendor-portal.html` + `legal-sign.html` to private static origin.
3. Set `VENDOR_PORTAL_BASE_URL=https://vendors.streamlinescada.com`.
4. Keep `VENDOR_UPLOAD_ENABLED` unset until quarantine/ClamAV path approved; then enable.
5. Start private bridge consumer against SQS; never expose Postgres.
6. Test from a network **without** Appgate before claiming acceptance.

## 11. Remaining blockers

- Live PG + browser CR acceptance session
- Chemical Logistics embedded tab init (A06)
- SES / legal signing prerequisites
- Public vendor DNS/API not provisioned
- Workflow-defined vendor form catalog completeness
- Tokenized released-document redeem endpoint

## 12. Rollback

**Employee Hub:** redeploy previous AMI/artifact; leave additive migrations in place (do not DROP). Feature flags / unused tables are safe.

**Vendor public:** disable CloudFront distribution / API stage; stop bridge consumers; revoke vendor sessions/invites. SQS messages remain in queue/DLQ for later replay.
