# A01–A42 Canonical Disposition Register

**Source of truth for IDs:** [`SLIOps-33fb7ad-Source-Audit.md`](./SLIOps-33fb7ad-Source-Audit.md)  
**Hardening prompt:** [`SLIOps-Consolidated-Cursor-Hardening-Prompt.md`](./SLIOps-Consolidated-Cursor-Hardening-Prompt.md)  
**Branch tip before this pass:** `f9ef17583eb53f5492b072be014f32fff865acf4`  
**Implementation SHA:** `7181b15177e820d8d7ba21e8805b85572f8745fb`  
**Evidence SHA clarification:** earlier release evidence cited `a4020a78…` — that SHA is **not** an ancestor of `f9ef175` (stale evidence from an amended tip).

**Supplemental (non-canonical) register:** [`A01_A42_DISPOSITION_REGISTER.md`](./A01_A42_DISPOSITION_REGISTER.md) — reconstructed identifiers; preserved for vendor-portal findings only. Do not treat its A01–A42 labels as the original audit.

Dispositions: **Fixed** | **Partial** | **Outstanding** | **Deferred** | **Verified offline** | **NOT RUN**

| ID | Original finding (summary) | Disposition | Changed source | Regression | Actual result | Limitation |
|---|---|---|---|---|---|---|
| A01 | Malformed MX 200 → empty complete sync | Fixed | `api/lib/maintainx-inventory/client.js` | `npm run maintainx:test`; malformed envelope unit path | Offline suite PASS where run | Live MX not contacted |
| A02 | GET `/current` performs DML | Fixed | `store-postgres.js` (read-only filter) | `shift-lifecycle.test.js`; PG harness A02 | Offline PASS; PG harness NOT RUN without disposable DB | Expired active rows need lifecycle worker |
| A03 | Concurrent shift overlap / future-as-current | Fixed | `store-postgres.js` advisory lock + starts_at≤now; mig `030` exclusion | Concurrent PG test | Logic PASS offline; exclusion NOT RUN until mig 030 | Memory store has no DB locks |
| A04 | Joint station/unit/shift/asset validation | Fixed | `assertShiftBelongsToStation` on log/handover; unit assert | Offline throw paths | Code path present | Mapped asset→station joint check still TEXT advisory |
| A05 | Arbitrary email / spoofed user IDs on assign | Fixed | `requireDirectoryEmployee` on schedule + shift start/ensure | Code path `UNKNOWN_ASSIGNEE` | Not live-directory tested | Directory must be populated |
| A06 | Cross-station schedule conflicts | Fixed | `logic.js` + routes schedule POST | `p0-harness.test.js` | PASS offline | Concurrent PG POST NOT RUN |
| A07 | Historical integration claim without policy | Fixed | `postgres.js` claim + mig `030` policy/eligibility | Code + harness A07 | Logic PASS; table NOT RUN until mig 030 | Backlog untouched |
| A08 | Disabled email burns attempts | Fixed | `markEmailDeliveryFailed({preserveAttempts})`, email-delivery deferred audit | Code review | Logic PASS | Live SES disabled by design |
| A09 | Nested BEGIN/COMMIT in 025 | Fixed | `025` without wrappers; `migrate.js` txn | Static + migrate strip | PASS review | Forced ledger-failure PG rollback NOT RUN |
| A10 | In-memory sync lock only | Fixed | `sync.js` `pg_try_advisory_lock` + stale recovery | Concurrent sync PG | Logic PASS; concurrent NOT RUN | Requires PG |
| A11 | Incremental watermark = completion time | Fixed | sync start − 15m overlap | Code review | Logic PASS | Live pagination race NOT RUN |
| A12 | Mapping conflicts / silent rename | Fixed | `mapping.js` reject conflicts & key collisions; no ON CONFLICT rename | Code path `MAPPING_CONFLICT` | Logic PASS | Simultaneous dual-approve PG NOT RUN |
| A13 | Multi-location overwrites site identity | Fixed | `ops_station_location_links` (030); stop overwriting `ops_site_identity_links` | Harness A13 | Logic PASS; table NOT RUN until 030 | Explicit site_key link still optional |
| A14 | Destructive worker tests on ops DB | Fixed | `assertDestructiveTestDbAllowed`; scoped deletes | `p0-harness.test.js` | PASS guard unit tests | Suites exit 2 without disposable DB |
| A15 | Pagination incomplete → complete:true | Fixed | client continuation validation (prior+this pass) | `maintainx:test` | PASS offline | Live MX pagination NOT RUN |
| A16 | Duplicate `opsMxSuggestions` id | Fixed | `opsMxLoadSuggestions` + `opsMxSuggestionsResults` | Static id check | PASS | — |
| A17 | Embedded Chemical Logistics dead | Fixed | `ops-logistics-mount.js`, hub tab mount, root `#opsLogisticsRoot` | `browser-harness.mjs` | Harness NOT RUN without Playwright; mount wired | Full CRUD needs API + session |
| A18 | Handover omit station_id | Fixed (prior) | CR unified UI + routes | handover tests | PASS offline | — |
| A19 | Station switch stale units | Partial | CR meta reload paths (prior) | Browser station switch | NOT RUN browser | Confirm against two stations |
| A20 | Station Setup limited inventory UI | Partial | MX actions/copy; still limited list | — | Partial | Full search/pagination UI incomplete |
| A21 | Mapping form retains prior name/key | Partial | suggestions click resets name/key | — | Partial | Full form-clear after success incomplete |
| A22 | Equipment empty vs error / missing assets | Fixed | `getStationEquipment` filters missing/inactive + `unavailable_assets`; production-unit parents inherit valid descendants (032) | hierarchy unit tests | PASS logic | Frontend error state UX Partial |
| A23 | Unauthorized controls visible | Partial | some hidden forms | Role browser matrix | NOT RUN | Capability matrix incomplete |
| A24 | Calendar UUID-heavy / swap UX | Partial | copy improvements | — | Partial | Week calendar / directory selectors incomplete |
| A25 | Deep links / back-forward | Partial | ops tab hash replaceState | — | Partial | Full CR subtab persistence incomplete |
| A26 | Handover attachment history/download | Partial | prior upload path; download gated | — | Partial | Clean-scan download continuity Outstanding |
| A27 | Logistics dirty draft loss | Fixed | mount dirty tracking; save-before-publish | Code path | Logic PASS | Browser dirty regression NOT RUN |
| A28 | Sites slice 200 / unstable product select | Fixed | pagination + site+product key in mount | Code path | Logic PASS | Server-side page API still returns full set |
| A29 | Placeholder Analytics panels | Outstanding | — | — | Not removed this pass | Scope deferred after P0/A17 |
| A30 | Legal console UUID entry | Deferred | signing remains disabled | — | Gated | No live signing |
| A31 | Equipment/WO not shown on log cards | Partial | backend fields exist | — | Partial | UI exposure incomplete |
| A32 | No periodic MX sync scheduler | Deferred | disabled until accepted | — | By design | Do not imply continuous sync |
| A33 | Classification preview 5000 cap | Outstanding | — | — | — | Truncation indicator still missing |
| A34 | Portal role admin in Station Setup | Outstanding | — | — | — | Move to Admin Users pending |
| A35 | Bundle string tests ≠ behavior | Partial | integrity harnesses added | p0 + browser harness | Unit PASS; browser NOT RUN | PG concurrency harness provided |
| A36 | Typography / design tokens | Partial | DM Sans on logistics; Hub already DM Sans | Visual | Partial | Full token harmonization incomplete |
| A37 | Technical employee copy | Partial | logistics + MX button copy register applied | Review | Partial | Broader CR/ops copy remaining |
| A38 | Multiple UI generations | Deferred | inventory only | — | No mass delete | — |
| A39 | Hierarchy / empty states | Partial | logistics empty/pager | — | Partial | — |
| A40 | OI in Station Setup | Outstanding | — | — | — | Move to contextual records pending |
| A41 | Seven onboarding commits reconcile | Deferred | no blind merge | — | — | Compare offline when requested |
| A42 | MSAL/uuid advisory / Entra | Deferred | no `--force` audit fix | — | Blocker documented | Supported dep remediations pending |

## Explicit P0 acceptance topics

| Topic | Status |
|---|---|
| Strict MaintainX response validation | Fixed (A01/A15) |
| Complete pagination / incomplete inventory | Fixed fail-closed |
| DB-backed sync locking | Fixed advisory lock (A10) |
| Incremental watermark correctness | Fixed overlap window (A11) |
| Mapping conflict prevention | Fixed (A12) |
| Multiple physical locations per station | Fixed additive links (A13) |
| DB-level shift concurrency | Fixed advisory + exclusion mig 030 (A03) |
| Cross-station employee schedule conflicts | Fixed (A06) |
| Verified employee identities | Fixed schedule + shift assign (A05) |
| Station/unit/asset/shift relationship validation | Fixed shift+unit; asset Partial (A04) |
| Persistent integration dispatch eligibility | Fixed policy tables + claim SQL (A07) |
| Historical backlog replay prevention | Fixed fail-closed claim |
| Email metrics / retry-budget preservation | Fixed preserveAttempts (A08) |
| Destructive test guards | Fixed (A14) |
| Atomic migrations / rollback | Fixed 025 wrappers; forced ledger failure NOT RUN (A09) |
