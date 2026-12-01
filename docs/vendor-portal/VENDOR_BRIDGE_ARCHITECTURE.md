# Vendor Portal & Vendor Bridge — Trust Boundary, IaC Proposal, Deployment

**Status:** Code + isolated adapter delivered on branch. **No AWS/DNS/IAM/Appgate changes applied.** External vendor acceptance is **not** claimed until provisioned and tested outside Appgate.

## 1. Public / private trust boundary

```text
                         INTERNET (no Appgate)
┌──────────────────────────────────────────────────────────────┐
│  vendors.streamlinescada.com                                 │
│  CloudFront → S3 (vendor-portal.html, legal-sign.html)       │
│  API Gateway → Lambda (vendor auth + submissions only)       │
│  Durable sessions / draft submissions (vendor-scoped)        │
│  Private S3 quarantine bucket (uploads, no public list)      │
└─────────────────────────────┬────────────────────────────────┘
                              │ Encrypted SQS (versioned envelopes)
                              │ No SQL / no internal API paths / no commands
                              ▼
┌──────────────────────────────────────────────────────────────┐
│  PRIVATE WOS (Appgate) — operations.streamlinescada.com      │
│  Bridge worker on EC2/ASG or private Lambda in VPC           │
│  Validates schema + vendor/contact scope + ClamAV            │
│  Imports as pending_review into existing vendor onboarding   │
│  PostgreSQL (internal only) · MaintainX · Control Room       │
│  Employee vendor-mgmt APIs never exposed publicly            │
└──────────────────────────────────────────────────────────────┘
```

### Must not cross the boundary

| Never expose to vendors | Allowed (scoped) |
|---|---|
| Employee directories | Own company/contact profile |
| Internal requests / workflows / audit | Own outstanding onboarding actions |
| MaintainX inventory | Own submission status + receipts |
| Control Room / Scheduling / Logistics | Assigned agreements (via signing invite) |
| Other vendors’ records | Own executed docs after employee release |
| Admin permissions | Correction responses |

## 2. Existing reuse

| Asset | Reuse |
|---|---|
| `vendor-workspace.html` / `vendor-portal.html` | External UI shell + auth |
| `legal-sign.html` + `api/lib/legal-signing/` | Single signing system; external base URL |
| `api/lib/vendor/identity/` | Invites, email codes, sessions, scoping |
| Encrypted legal mail outbox / S3 / ClamAV | Unchanged private path |
| `VENDOR_PORTAL_BASE_URL` | External invite + signing links |
| `OPERATIONS_PORTAL_BASE_URL` / `PORTAL_BASE_URL` | Internal employee signing links |

Legal signing stays **disabled** until SES + security prerequisites are satisfied (`requireReady` / mail gates unchanged). Private signing keys never leave WOS.

## 3. Message schema (v1)

Implemented in `api/lib/vendor/bridge/schemas.js` and exercised by `import-adapter.js`.

**Inbound:** `vendor.profile.submitted`, `vendor.contact.submitted`, `vendor.form.draft_saved`, `vendor.form.submitted`, `vendor.document.uploaded`, `vendor.correction.response`

**Outbound:** `wos.status.update`, `wos.document.available`, `wos.signing.invite`, `wos.submission.receipt`

Every envelope requires `schemaVersion`, `kind`, `idempotencyKey`, `vendorRef`. Forbidden fields include `sql`, `command`, `internalPath`, `apiPath`, `execute`, `role`, `permissions`. Historical 349-event integration backlog is **not** used.

## 4. AWS infrastructure & IAM requirements (proposal only)

### Resources

| Resource | Purpose |
|---|---|
| Route53 `vendors.streamlinescada.com` | Public vendor DNS |
| ACM cert (us-east-1 for CloudFront) | TLS |
| S3 `sliops-vendor-portal-static` | Frontend objects |
| CloudFront distribution | HTTPS front door; `Referrer-Policy: no-referrer` |
| API Gateway HTTP API + WAF | Rate limits; vendor routes only |
| Lambda `vendor-portal-api` | Auth codes, sessions, submissions |
| DynamoDB or Aurora Serverless (optional) | Temporary sessions/submissions if split from WOS PG |
| S3 `sliops-vendor-quarantine` | Upload quarantine; block public ACL |
| SQS `vendor-bridge-inbound` + DLQ | Encrypted (KMS) inbound |
| SQS `vendor-bridge-outbound` + DLQ | Status/receipts/signing notices |
| KMS CMK | SQS + S3 SSE |
| Private worker (EC2 role or VPC Lambda) | Import adapter; ClamAV; WOS PG |
| Secrets Manager | Session HMAC, OTP pepper (no legal private keys in public Lambda) |

### IAM sketch

- **Public Lambda role:** write quarantine prefix; send to inbound SQS; read/write own session store; **deny** EC2/PG/SG to WOS.
- **Bridge worker role:** receive/delete SQS; get quarantine objects; put cleaned objects to private docs bucket; connect to WOS PG SG; invoke ClamAV path; **deny** public CloudFront invalidation except release pipeline.
- **No** shared credentials with MaintainX write APIs on the public side.

### Cyber / Appgate provisioning

1. DNS + cert + CloudFront for `vendors.streamlinescada.com` (public).
2. Keep `operations.streamlinescada.com` behind Appgate unchanged.
3. WAF rules: geo/rate; block `/hub/*` and employee vendor-mgmt paths on public API.
4. Appgate: no vendor identity requirement; employees continue existing policies.
5. SES production access for vendor codes + signing mail (blocker until approved).
6. Security review of quarantine → clean promotion path.

## 5. Deployment & rollback

### Deploy (after Cyber approval)

1. Apply migrations `026`, `027` on WOS DB (employee app).
2. Deploy employee Hub build (Control Room parity) behind Appgate as today.
3. Publish `vendor-portal.html` + `legal-sign.html` to public static bucket.
4. Deploy public Lambda/API with `VENDOR_PORTAL_BASE_URL=https://vendors.streamlinescada.com`.
5. Deploy bridge worker with inbound/outbound queues; start closed-loop dry-run.
6. Smoke from a network **without** Appgate.

### Rollback

1. CloudFront: previous static version / disable distribution.
2. API Gateway stage: previous Lambda alias.
3. Stop bridge worker consumers (messages remain in SQS/DLQ).
4. Employee Hub: previous AMI/artifact; migrations are additive — do not drop `cr_*` parity tables.
5. Revoke outstanding vendor invites/sessions via existing revoke APIs.

## 6. Remaining infrastructure blockers

| Blocker | Impact |
|---|---|
| DNS + ACM + CloudFront not provisioned | No public vendor hostname |
| Public API Gateway/Lambda not provisioned | Portal cannot leave Appgate network |
| SES production + SPF/DKIM | Email codes / signing invites blocked |
| Quarantine bucket + ClamAV path wiring for public uploads | Binary uploads stay notice-only |
| Appgate/WAF policy review | Required before go-live |
| Legal signing feature flag / mail prerequisites | Signing remains disabled by design |
| Outside-Appgate penetration + acceptance test window | External acceptance cannot be claimed yet |

## 7. Code map

| Path | Role |
|---|---|
| `vendor-portal.html` | External UI (company, drafts, submissions, doc notices) |
| `api/lib/vendor/identity/routes.js` | Vendor auth + workspace + submissions; invite → portal |
| `api/lib/vendor/external-submissions.js` | Vendor-scoped draft/submit store |
| `api/lib/vendor/bridge/schemas.js` | Versioned envelopes |
| `api/lib/vendor/bridge/import-adapter.js` | Private import worker (testable in-memory) |
| `api/lib/legal-signing/service.js` | External vs internal base URL split |
