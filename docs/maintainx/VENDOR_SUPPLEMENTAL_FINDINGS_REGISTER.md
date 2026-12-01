# Supplemental Vendor Findings Register

This register preserves vendor-portal / Vendor Bridge findings that were captured in the **reconstructed** `A01_A42_DISPOSITION_REGISTER.md` before the original audit file was recovered.

**Important:** Reconstructed A01–A42 identifiers in that file **do not** correspond to the original audit. Use [`A01_A42_CANONICAL_DISPOSITION_REGISTER.md`](./A01_A42_CANONICAL_DISPOSITION_REGISTER.md) for original A01–A42.

| Supp ID | Finding | Disposition | Evidence |
|---|---|---|---|
| V01 | Vendor portal must not use employee MaintainX proxy | Fixed | `/api/vendor-portal` + allowlisted public adapter |
| V02 | Vendor draft restore/edit | Fixed | `vendor-portal.html` draft submit path |
| V03 | Duplicate submission prevention | Fixed | idempotency keys + bridge consumer |
| V04 | Persistent submission confirmation | Fixed | sessionStorage banner |
| V05 | Released document downloads via token | Fixed (scoped redeem; transport gated) | `GET /vendor/workspace/documents?token=` validates vendor-scoped token; file bytes remain disabled |
| V06 | Public uploads / legal signing / external transport | Disabled by design | Keep gated |
| V07 | Vendor IaC | Proposal only | `deploy/vendor-portal-iac/` — **do not apply** |
| V08 | Employee APIs / PostgreSQL must not be public | Preserved | Public adapter deny `/hub/*`, `/vendors`, MX paths |
| V09 | Workflow-defined vendor forms | Partial | Profile + document forms local; full workflow form catalog incomplete |

Preserved reconstructed register: [`A01_A42_DISPOSITION_REGISTER.md`](./A01_A42_DISPOSITION_REGISTER.md).
