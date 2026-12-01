# Vendor Portal IaC (proposal only — do not apply)

Corrected architecture: **CloudFront → private S3 (static) + CloudFront Behaviors → API Gateway HTTP API → Lambda**.  
WAF associates with **CloudFront** (and optionally API Gateway stage), not an orphaned ALB/REST mismatch.

External production integrations remain **disabled** (`VENDOR_UPLOAD_ENABLED` unset, legal signing gated, bridge consumers off until Cyber cutover).

## Resources (`main.tf` sketch)

See `main.tf` in this folder for reviewable Terraform. It is intentionally not wired to a remote state backend.

## Cyber provisioning request (concise)

1. DNS: `vendors.streamlinescada.com` → CloudFront distribution (public).
2. ACM certificate in `us-east-1` for the vendor hostname.
3. Create private S3 origin for static portal assets (OAC; block public ACLs).
4. Create API Gateway HTTP API + Lambda `vendor-portal-api` with allowlisted `/vendor/*` only.
5. Attach AWS WAF (rate limit, AWS managed common rules) to CloudFront.
6. DynamoDB table for temporary vendor sessions/submissions (or confirm reuse of private bridge queue pattern).
7. Quarantine S3 bucket + KMS CMK; no public list/get.
8. SQS inbound/outbound + DLQs (SSE-KMS) for Vendor Bridge.
9. IAM roles scoped as in `main.tf` comments — public Lambda **cannot** reach WOS Postgres SG.
10. Keep `operations.streamlinescada.com` Appgate-protected and unchanged.

## Explicit non-actions

- Do not open WOS EC2/Postgres to the internet.
- Do not attach employee MaintainX proxy to the public distribution.
- Do not enable SES/legal signing until existing WOS prerequisites clear.
