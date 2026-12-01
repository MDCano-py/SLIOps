# A01–A42 Disposition Register (RECONSTRUCTED — SUPPLEMENTAL ONLY)

> **Not canonical.** Original audit IDs are in [`A01_A42_CANONICAL_DISPOSITION_REGISTER.md`](./A01_A42_CANONICAL_DISPOSITION_REGISTER.md).  
> This file is preserved as supplemental evidence (especially vendor-portal findings also summarized in [`VENDOR_SUPPLEMENTAL_FINDINGS_REGISTER.md`](./VENDOR_SUPPLEMENTAL_FINDINGS_REGISTER.md)). Its A## labels do **not** match the original audit.

**Branch tip:** see `RELEASE_EVIDENCE.md`  
**Source document:** originally missing; later recovered as `SLIOps-33fb7ad-Source-Audit.md`.

This register reconstructed A01–A42 from:

1. The mandatory confirmation topics in the Final Functional Reconciliation request.
2. MaintainX / Control Room / vendor findings verified against commit lineage from `33fb7ad` onward.
3. Actual offline regression commands run during this pass.

Dispositions: **Fixed** | **Partial** | **Outstanding** | **Not reproducible**

| ID | Finding | Disposition | Changed source files | Regression test | Actual result | Remaining limitation |
|---|---|---|---|---|---|---|
| A01 | Migration 025 not single-atomic with migrate bookkeeping (nested BEGIN/COMMIT) | Fixed | `scripts/db/migrate.js` | Manual review of strip logic; `npm run maintainx:test` | PASS (suite); migrate strip reviewed | Live migrate against staging PG not executed |
| A02 | GET `/hub/control-room/current` must not mutate | Fixed | `api/lib/control-room/store-postgres.js` | `node --test scripts/control-room/shift-lifecycle.test.js` | PASS | Expired active rows remain until explicit lifecycle completes them |
| A03 | Concurrent overlapping shift creation | Fixed | `store-postgres.js` createActiveShift `FOR UPDATE` | shift-lifecycle overlap test | PASS | Memory store has no row locks |
| A04 | Station/unit relationship validation on log/board/handover | Fixed | `store-postgres.js` `assertUnitBelongsToStation`; parity unit rows | Offline unit mismatch throw path in parity save | Code path present; PG live not run | Asset↔station mapping still advisory TEXT |
| A05 | Malformed MaintainX list/JSON handling | Partial | `api/lib/maintainx-inventory/client.js` | `npm run maintainx:test` | PASS existing client tests | No dedicated `MX_MALFORMED` schema validator |
| A06 | Chemical Logistics embedded init | Outstanding | — | Code inspection | FAIL (dead tab) | `ops-logistics.js` not loaded; no `tab('logistics')` |
| A07 | Duplicate DOM id `opsMxSuggestions` | Fixed | `index.html`, `hub-ops-unified.js` | Static id uniqueness grep | PASS (button→`opsMxLoadSuggestions`) | Other historical modal template ids elsewhere |
| A08 | Handover submission incomplete / unstructured WO+unit | Fixed | mig `029`, `parity.js`, routes, CR UI | `node --test scripts/control-room/handover-structured.test.js` | PASS carry-forward; structured tables wired | Live PG insert of 029 not executed here |
| A09 | Historical integration backlog claimable by worker | Fixed | `api/lib/hub/db/postgres.js` claim watermark | Code review + watermark filter | PASS logic review | Requires `INTEGRATION_CLAIM_WATERMARK` env in deploy |
| A10 | Email disabled counted as sent | Fixed | `email-delivery.js` / send-email | maintainx inventory email classify test | PASS | Live SES still blocked |
| A11 | Disabled transport burns retry budget tightly | Partial | existing 6h backoff | email-delivery review | PASS backoff exists | Attempts still increment toward max |
| A12 | Schedule assignments without directory verify | Fixed | `routes.js` schedule POST | Code path returns `UNKNOWN_ASSIGNEE` | Not live-tested | Directory must be populated |
| A13 | Dead Control Room / ops navigation | Partial | CR tabs wired; MX suggestions button fixed | Browser fixture deferred | CR tabs code-complete | Logistics tab still dead (A06) |
| A14 | Control Room UI wording / non-SCADA consistency | Fixed | `index.html` CR copy | Visual copy review | PASS | Design polish ongoing |
| A15 | MaintainX inventory sync checkpoint integrity | Fixed | mig 025 + sync service | `npm run maintainx:test` | PASS | Live MX sync not run |
| A16 | Station Setup mapping UI connection | Fixed | prior `33fb7ad` | prior suite | PASS offline | Live mapping acceptance pending MSI |
| A17 | Auto-create shift on GET | Fixed | `747bb2e` + A02 | shift-lifecycle | PASS | — |
| A18 | Explicit shift start required | Fixed | routes `/shifts/start` | control-room tests | PASS offline where run | — |
| A19 | Integration backlog admin retry guard | Fixed | hub routes `confirm_historical` | code inspection | PASS | Worker claim now also watermarked (A09) |
| A20 | Email outbox audit states deferred/failed | Fixed | `14febd7` | maintainx:test | PASS | — |
| A21 | Legal signing remain disabled | Fixed (by design) | legal-signing gates | requireReady paths | PASS gated | SES prerequisites |
| A22 | Vendor portal must not use employee MX proxy | Fixed | `api/vendor-portal.js`, public adapter, server-core | vendor-bridge-e2e | PASS | Nginx staging conf still documents maintainx path for vendors until Cyber updates |
| A23 | Vendor draft restore/edit | Fixed | `vendor-portal.html` | Manual code path | PASS logic | Browser fixture not run |
| A24 | Duplicate submission prevention | Fixed | idempotency keys + bridge | vendor-bridge-e2e | PASS | — |
| A25 | Persistent submission confirmation | Fixed | sessionStorage banner | code path | PASS logic | Browser fixture not run |
| A26 | Actionable outstanding requirements | Partial | portal outstanding list | code | PASS render | Workflow-defined form catalog incomplete |
| A27 | Workflow-defined forms/docs | Partial | outstandingActions from record | — | Partial | Full form schema engine not expanded |
| A28 | Correction request/resubmit | Fixed | portal + bridge kinds | e2e correction path | PASS | — |
| A29 | Sign-out / session revocation | Fixed | logout button + auth logout | code | PASS logic | Live cookie revoke not browser-tested |
| A30 | Expired session recovery | Fixed | 401 → sign-in form | code | PASS logic | — |
| A31 | Assigned agreement listing | Partial | workspace `agreements` field | code | PASS empty-safe | Needs employee assignment data |
| A32 | Released document downloads | Partial | tokenized download UI | code | PASS UI | Token redeem endpoint stubbed |
| A33 | Upload disabled until infra | Fixed | `VENDOR_UPLOAD_ENABLED` gate | e2e upload when enabled | PASS | Production upload off |
| A34 | Bridge producer auth + binding | Fixed | private-consumer | e2e | PASS | — |
| A35 | Bridge replay/idempotency | Fixed | import adapter | e2e | PASS | — |
| A36 | Employee review decisions outbound | Fixed | private-consumer | e2e | PASS | — |
| A37 | Signing keys never leave WOS | Fixed | invite payload `signing_authority=private_wos` | e2e | PASS | — |
| A38 | Internal/external signing URL split | Fixed | legal-signing service | vendor-bridge-acceptance | PASS | Legal still disabled |
| A39 | Quick shift entry parity | Fixed | CR UI + batch logs | code + prior | PASS offline where covered | Live browser pending |
| A40 | Working Board categories accessible | Fixed | board column buttons | code | PASS | Visual kanban vs reference differs |
| A41 | Printable handovers with structured rows | Fixed | print builder + UI | code | PASS logic | Live print browser pending |
| A42 | Release must not require vendor infra for CR | Fixed (process) | CR independent of vendor IaC | evidence doc | PASS | Vendor external acceptance separately blocked |

## Specifically confirmed topics

| Topic | Maps to | Result |
|---|---|---|
| Migration 025 atomicity | A01 | Fixed in migrate runner |
| PG current-shift GET no mutations | A02 | Fixed |
| Concurrent shift protection | A03 | Fixed |
| Station/unit/asset validation | A04 | Fixed for units; assets partial |
| Malformed MaintainX responses | A05 | Partial |
| Chemical Logistics initialization | A06 | Outstanding |
| Duplicate DOM ID removal | A07 | Fixed for opsMxSuggestions |
| Handover submission | A08 | Fixed structured |
| Historical backlog at claim | A09 | Fixed watermark |
| Email delivery metrics | A10 | Fixed |
| Disabled transport retry budget | A11 | Partial |
| Verified employee assignment identities | A12 | Fixed on schedule POST |
| Dead-button / navigation audit | A13 | Partial (logistics) |
| UI wording / design consistency | A14 | Fixed CR copy |
