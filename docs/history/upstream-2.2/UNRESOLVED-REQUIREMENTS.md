# Unresolved requirements register

These are business decisions that neither build could confirm. Where a default had to be chosen it is configurable and listed here; no default should be treated as approved because it shipped. Confirmed requirements (three operators per shift, four distinct vendor contributors, operator-only acknowledgements and the other Dec 2–3 decisions) are **not** listed here and are enforced.

## Configurable policies with an interim default

| ID | Question | Interim default | Setting | Decision owner | Effect of the default |
|---|---|---|---|---|---|
| U-01 | How far back can an operator read Shift Log history at the sites they're assigned to? | 72 hours before the start of their assignment | `SLIOPS_SITE_HISTORY_LOOKBACK_HOURS` (0 = Corrective rule: only events inside the assignment window) | Operations + Cyber | An incoming operator sees three days of recent events at their own site(s). Other sites stay hidden unless the operator authored the entry or is an assignee. |
| U-02 | Should operators also see recent history for sites they are covering through the Job Board before the shift starts? | No. Future assignments grant nothing. | — (code change) | Operations | Covering operators see history once their shift starts. |
| U-03 | Who may apply for Job Board coverage? | Any enrolled employee. The award still requires the operator role and supervisor approval. | `SLIOPS_COVERAGE_APPLICANT_ROLES` | Operations | Non-operators can apply but can't be awarded until they're enrolled as operators. |
| U-04 | Who may reopen a closed record, and to what state? | Supervisor, Admin, High Admin. Reopen requires a reason and is audited. Notes, SOPs and shifts return to *published*, others to *active*. Started shifts and submitted forms/handovers can't be reopened. | `SLIOPS_REOPEN_ROLES` | Operations + Records owner | Corrections stay traceable; no silent edits. |
| U-05 | Should every Legal user see every agreement, or only the documents they prepared or sign? | Participants (preparer, signers) and High Administrators only | — (code change in `can_read`) | Legal | A second Legal user can't view an agreement they weren't assigned to. |
| U-06 | Teams notifications: incoming webhook, or a Graph-based Teams app with per-user delivery? | Webhook adapter, disabled until configured | `SLIOPS_NOTIFY_CHANNELS`, `SLIOPS_TEAMS_WEBHOOK_URL` | IT / Cyber | No external notifications are sent until a channel is approved. In-app notifications always work. |

## Open requirements (not implemented: need inputs or decisions)

| ID | Item | What's needed | Current behaviour |
|---|---|---|---|
| U-07 | Schedule import for driver and other non-operator categories, and the actual production rota | The current workbook/export and its category rules | Only operator rows import; others are rejected, not guessed. |
| U-08 | Correction workflow for started shifts and for submitted forms and handovers | Business rules for corrections and amendments | Started shifts and submitted handovers/forms are immutable; reopen is refused. |
| U-09 | Handover prefill from open tasks, shift-log events and OOS equipment; incoming acknowledgement per site | Which records prefill which sections; whether acknowledgement is per site | Manual handover sections; acknowledgement is per operator during a later shift. |
| U-10 | What does "closing" a shift mean? Closed shifts stop counting for site-history access and overlap. | Confirm the meaning (cancellation vs completion) | Only *published* shifts count. |
| U-11 | MaintainX live synchronization, location crosswalk approval and asset refresh cadence | Protected API key, organization ID, approved mapping review | Snapshot command and inheritance are implemented and tested with recorded data. The real API has not been called. |
| U-12 | Vendor registry (Jordan) discovery and Business Central eligibility; legal routing for MSA/NDA flags | Registry access, Business Central connection, legal branch rules | MSA/NDA are captured as fields; `erp_status` stays *unverified*. No vendor is activated automatically. |
| U-13 | BOL, JSA Full/Lite and Safe Work Permit | HSE/transport-approved forms, hazard libraries and signing responsibilities (see `SOURCE-FORM-INVENTORY.md`) | Deliberately disabled. No approximated safety paperwork. |
| U-14 | Legal standing of internal electronic signatures; external vendor signing (OTP); sealed evidence | Legal decision | Internal, identity-bound execution with hashes. Not a certificate-based digital signature. |
| U-15 | Real AuthBridge OIDC contract, Appgate boundary, role mapping from the directory, session revocation | Staging access and a Cyber review | OIDC and trusted-header adapters are implemented; tests use the trusted-header test identity. |
| U-16 | Versioned document template registry for exact layouts (handover report, BOL…) | Approved layouts | Generic `record-v1` renderer. Exports record the renderer and data revision. |
| U-17 | Configurable workflow/form builder; delegation; escalation; real-time push (SSE) | Product scope decision | Fixed workflows; 10-second change sync. |
| U-18 | Legacy SLIOps record migration and approved mappings | Legacy export and mapping sign-off | Not imported. |
| U-19 | UNS/Snowflake publication worker, service identity for event consumers, semantic/RAG/feature layers | Platform decisions (HiveMQ, Snowflake, governance) | Event receipts API exists; consumers must authenticate as High Admin until a service identity is approved. |
| U-20 | Data retention, WORM storage for audit and executed documents, DLP | Records-retention policy | Append-only tables; S3 retention isn't configured by this package. |
| U-21 | Performance at production volume (large Shift Log, permission filtering, unacknowledged-event scans) | Production-like data on staging | Functionally tested only; no load test. |
