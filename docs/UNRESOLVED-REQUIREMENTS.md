# Unresolved requirements register: SLIOps 2.3

This register lists business decisions that no build could confirm, and open scope. Where a default had to be chosen, it is **configurable** and listed here. A shipped default is not an approved decision.

Confirmed requirements are enforced and not listed: three operators per shift, four distinct vendor contributors, operator-only mandatory acknowledgements, and the other Dec 2–3 decisions. Earlier registers are in `history/`.

## A. Configurable policies with an interim default

| ID | Question | Interim default | Setting | Owner |
|---|---|---|---|---|
| U-01 | How far back can an operator read Shift Log history at the sites they're assigned to? | 72 hours before their assignment. Completed shifts keep granting history. | `SLIOPS_SITE_HISTORY_LOOKBACK_HOURS` (0 = only events inside the assignment window) | Operations + Cyber |
| U-02 | Do Job Board cover operators see site history before their covering shift starts? | No. Future assignments grant nothing. | Code change | Operations |
| U-03 | Who may apply for Job Board coverage? | Any enrolled employee. Award requires operator role and supervisor approval. | `SLIOPS_COVERAGE_APPLICANT_ROLES` | Operations |
| U-04 | Who may reopen closed records? | Supervisor, Admin, High Admin, with a reason and audit entry | `SLIOPS_REOPEN_ROLES` | Operations + Records |
| U-05 | Should all Legal users see all agreements? | No. Only participants and High Admin. | Code change (`can_read`) | Legal |
| U-06 | Teams: webhook, or a Graph-based Teams app with per-user delivery? | Webhook adapter, off until configured | `SLIOPS_NOTIFY_CHANNELS`, `SLIOPS_TEAMS_WEBHOOK_URL` | IT / Cyber |
| U-22 | How should role-assigned workflow steps be resolved by default? | `first_responder` (any holder completes). The builder can pick `designated` or `all_approvers` per step. | `SLIOPS_WORKFLOW_ROLE_POLICY` | Business owners |
| U-23 | For **all approvers** steps, does one "No" end the step? | Yes. One "No" takes the No branch immediately; "Yes" needs every holder at step entry. | Code change | Business owners |
| U-24 | If a designated person loses the role, should runs reroute automatically? | No. New runs fail closed and an administrator publishes a replacement definition. Delegation is open (U-17). | Code change | Business owners |

## B. Records from earlier builds (reported, never changed automatically)

| ID | Item | Behaviour | How to see them |
|---|---|---|---|
| U-10 | Shifts in the legacy `closed` state | Earlier builds didn't distinguish completed from cancelled. They stay `closed`, don't grant site history and can't be reclassified through the lifecycle action. Operations decides each one. | `manage preflight` › REVIEW legacy closed shifts |
| U-25 | Mandatory notices published before audience selection | They keep the targeting they were published with: named assignees, otherwise all operators. Any **revision** must choose an explicit audience. | `manage preflight` › REVIEW notices without explicit audience |
| U-26 | Workflow runs pinned before role policies existed | Behave as first responder, which is how they were published | — |

## C. Open scope (not implemented: needs inputs or decisions)

| ID | Item | Current behaviour |
|---|---|---|
| U-07 | Driver and other non-operator roster categories; arbitrary Excel matrix layouts | CSV and row-based XLSX for operators only; other rows are rejected, not guessed |
| U-08 | Corrections to started shifts | Started shifts are immutable. Submitted forms and handovers can be amended with an audit trail. |
| U-09 | Live work-order and equipment-condition handover prefill | Suggestions come from SLIOps records only; work orders and unit conditions are entered manually |
| U-11 | MaintainX live sync, crosswalk approval and refresh cadence | Read-only snapshot command; the real API hasn't been called |
| U-12 | Jordan vendor registry; Business Central eligibility; MSA/NDA legal routing | `erp_status` stays *unverified*; no automatic activation |
| U-13 | BOL, JSA Full/Lite, Safe Work Permit | Disabled until HSE/transport-approved forms exist (`SOURCE-FORM-INVENTORY.md`) |
| U-14 | Legal standing of internal e-signatures; external vendor signing (OTP) | Internal, identity-bound execution with hashes and visual placement; not certificate-based |
| U-15 | Real AuthBridge OIDC, Appgate, directory role mapping, session revocation | Adapters implemented; staging acceptance (A3–A5) required |
| U-16 | Versioned document template registry for exact layouts | Generic `record-v1` renderer |
| U-17 | Workflow delegation, escalation, parallel steps; real-time push (SSE) | Not implemented; 10-second sync |
| U-18 | Legacy SLIOps record migration | Not imported |
| U-19 | UNS/Snowflake publication worker; service identities for event consumers | Event receipts API exists; consumers authenticate as High Admin until approved |
| U-20 | Retention, WORM storage, DLP | Append-only tables; bucket retention not configured by this package |
| U-21 | Performance at production volume | Functional and concurrency tests only; no load test |
| U-27 | Advanced supervisor reporting | Basic supervisor tab, acknowledgement report and audit explorer only |
