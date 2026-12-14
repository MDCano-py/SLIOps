# FINAL RELEASE CORRECTIONS — b49375a

An independent source inspection of the committed b49375a archive was completed. All 146 backend tests were executed locally: 141 passed and five PostgreSQL-only tests were skipped.

Do not redesign the application or introduce additional product modules.

Correct the following verified defects:

1. The backend packager includes deploy/runtime-grants.sql, but activate-backend.sh rejects every SQL file. Establish a strict allowlist for approved deployment scripts and reject arbitrary SQL and database dumps. Test the actual remote activation path.

2. Update restricted PostgreSQL runtime grants for migrations 4 and 5, including safety form schemas, external invitations/evidence/deliveries, MaintainX status, Business Central observations and migration reconciliation. Test every affected workflow using the restricted runtime role, not the schema owner.

3. Separate migration credentials from runtime credentials. The backend activation script must not require database ownership or DDL permissions in the runtime account.

4. Implement safe failed-activation recovery. Validate before switching pointers, preserve previous releases, serialize deployments and restore the previous compatible release when activation fails. If migrations prevent safe application rollback, enter controlled database recovery instead. Include first-install failure handling.

5. Correct health semantics. Return an appropriate failure status when the database or required schema is unavailable. Verify actual applied migration versions, running backend commit and target identity. Deployment success must require a healthy response, not merely HTTP 200.

6. External signing delivery payloads currently retain plaintext invitation tokens and OTPs. Encrypt pending delivery payloads, restrict access, redact sensitive errors and purge sensitive material after delivery, expiry or revocation. Keep external signing disabled until Legal and Cyber acceptance.

7. Build production artifacts from the exact approved committed Git revision. Reject dirty or contaminated source trees. Bind the manifest and artifact digest to the source revision.

8. Query the actual running backend for UI compatibility. Apply compatibility checks to deployment and rollback. Enforce immutable release directories, strict file allowlists, safe ZIP extraction and file-level manifest verification.

9. Establish stable, protected deployment control scripts outside the current application release. Validate all SSM arguments, including empty optional arguments. Do not depend on an already-installed application to perform the initial installation.

10. Provide genuinely isolated staging and production target configurations. Do not assign both environments the same port on the same host. Restrict SSM and S3 deployment permissions to the intended application and environment.

11. Complete operator qualification validation, audited started-shift corrections and production roster compatibility. Preserve mandatory notice, SOP and incoming handover acknowledgements. Explicitly document and obtain approval for any SOP blocking policy.

12. Add automated secret scanning and include browser_release in deploy/test-all.sh.

Run the full SQLite and PostgreSQL suites, all Chromium suites, restricted-runtime permission tests, dependency scans, formatting checks and isolated Linux deployment activation and failure-recovery tests.

Local PowerShell dry runs alone are insufficient.

Commit the corrections to release/operational-acceptance. Provide reproducible evidence tied to the final commit SHA.

Do not merge to main, deploy to EC2 or modify production infrastructure without explicit authorization.

This is a bounded corrective task, not another redesign or feature expansion. Logistics remains disabled.
