# Vendor onboarding acceptance & legal signing verification

## Vendor onboarding acceptance (code-level)

Offline suite: `node scripts/security/vendor-bridge-acceptance-test.js`

| Case | Expected |
|---|---|
| Vendor auth without employee identity | Email-code + `sliops_vendor_session` only |
| Vendor access without Appgate | Requires public `vendors.streamlinescada.com` (blocked until provisioned) |
| Cross-vendor denial | Contact must belong to vendorRef |
| Employee endpoint denial | Public API must not mount `/hub/*` or employee `/vendors*` |
| Expired/revoked invites | Existing invitation consume errors (`invite_expired` / `invite_revoked`) |
| Session revocation | Existing logout/revoke session path |
| Invalid submission | Bridge schema rejects forbidden kinds/fields |
| Duplicate submission | Idempotency returns `duplicate: true` |
| Document quarantine | Failed scan → `BRIDGE_DOCUMENT_QUARANTINED` |
| Restricted downloads | External view scrubbing; executed docs only when released |
| Bridge integrity / replay | Versioned envelope + idempotency store |
| Failed sync recovery | SQS DLQ + redrive (infra); adapter re-import safe |
| Workflow integration | Imports stay `pending_review` — no self-approval |
| Document version binding | Legal signing hashes/version unchanged |
| Internal/external signing URL separation | `OPERATIONS_PORTAL_BASE_URL` vs `VENDOR_PORTAL_BASE_URL` |

## Legal signing verification

- Single system: `api/lib/legal-signing/*` + `legal-sign.html` / `legal-console.html`.
- External invites use `VENDOR_PORTAL_BASE_URL`; internal use `OPERATIONS_PORTAL_BASE_URL` or `PORTAL_BASE_URL`.
- Private cryptographic keys remain on WOS; public Lambda must not receive signing private keys.
- Feature remains gated by existing readiness/mail checks — **do not enable** until SES + security prerequisites are met.
- No second competing signing stack introduced.

## External acceptance gate

**Do not claim external vendor acceptance** until:

1. `vendors.streamlinescada.com` is live on public internet.
2. Auth + submission smoke tests succeed from a network without Appgate.
3. Bridge worker imports a real pending submission into WOS review.
4. Cross-vendor isolation re-tested against production-like data.
