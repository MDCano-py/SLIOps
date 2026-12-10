# Staging acceptance checklist: SLIOps 2.3

Complete each item on the **isolated staging** deployment, using real enrolled identities in their real roles. Administrator accounts don't count as a test of operator, vendor or Legal behaviour.

**Columns:**
- **Owner**: the team that signs off the item.
- **Stop?**: if this item fails, staging must not proceed to a pilot.

Automated test results are a prerequisite, not acceptance.

| # | Area | Check | Owner | Stop? | Result / tester / date |
|---|---|---|---|---|---|
| **A** | **Platform and security** | | | | |
| A1 | Release | `deploy/test-all.sh` results (lint, 104 SQLite (99 pass + 5 skip), 104 PostgreSQL, 11 + 10 Chromium) attached to the change | IT | Yes | |
| A2 | Release | `deploy/security-scan.sh` reports 0 known vulnerabilities on the day of deployment | IT / Cyber | Yes | |
| A3 | Identity | Sign-in through AuthBridge OIDC with real staging users; the subject matches enrollment; sign-out works | IT / Cyber | Yes | |
| A4 | Identity | Disabling a user blocks their next request; role changes take effect immediately | Cyber | Yes | |
| A5 | Perimeter | Staging host reachable only through Appgate; port 3012 not reachable externally; identity headers stripped by Nginx | Cyber | Yes | |
| A6 | Headers | Browser shows the CSP, `X-Frame-Options: DENY` and `nosniff` on staging; no console CSP errors | Cyber | No | |
| A7 | Storage | PDF upload is stored in the private bucket, encrypted; the scanner rejects the EICAR test file | Cyber | Yes | |
| A8 | Integrity | `manage verify` reports 0 problems; `manage preflight` has no BLOCK lines | IT | Yes | |
| A9 | Backup | Backup and restore test from `ROLLBACK.md` §1 completed and recorded | IT / DBA | Yes | |
| **B** | **Control Room** | | | | |
| B1 | Mandatory notices | Supervisor publishes to **selected** operators: only they are gated and notified; others and supervisors are not | Operations | Yes | |
| B2 | Mandatory notices | Publishing to **all operators** is refused until the confirmation box is ticked; the confirmation is recorded with name and time | Operations | Yes | |
| B3 | Mandatory notices | A new operator enrolled afterwards receives the all-operator notices only, not targeted ones | Operations | No | |
| B4 | Shift Log | Operator reports at another site; history is visible per the agreed look-back (U-01); other sites stay hidden | Operations / Cyber | Yes | |
| B5 | Shift Log | MaintainX asset picker shows inherited equipment (if discovery is approved), or falls back to a location-wide entry | Operations | No | |
| B6 | Handover | Autosave survives a network drop (disconnect Wi-Fi mid-typing, reconnect): no lost text, no duplicate handover | Operations | Yes | |
| B7 | Handover | Suggestions come only from authorized records at the operator's sites; every section is editable | Operations | No | |
| B8 | Handover | Incoming operator acknowledges during their later shift; after an amendment the new revision needs a new acknowledgement and the old receipt stays | Operations | Yes | |
| B9 | Tasks / SOPs | Task progress by assignee; SOP acknowledgement per revision | Operations | No | |
| **C** | **Scheduling** | | | | |
| C1 | Import | Real roster CSV or XLSX previews correctly in Central time (including a DST week); publish is all-or-nothing | Operations | Yes | |
| C2 | Rules | Exactly 3 operators per published shift; no double-booking of an operator or a site | Operations | Yes | |
| C3 | Lifecycle | Supervisor completes an elapsed shift and cancels a future one with reasons; started shifts can't be edited | Operations | Yes | |
| C4 | Legacy | Any `closed` shifts listed by `preflight` are reviewed and documented (not reclassified automatically) | Operations | No | |
| C5 | Job Board | Any employee can apply; only an operator can be awarded; the award updates the shift | Operations | No | |
| **D** | **Requests, vendors and workflows** | | | | |
| D1 | Vendor | Four distinct contributors edit their own sections at the same time without conflicts; reviewer then AP approve | AP / Vendor owner | Yes | |
| D2 | Vendor | Requester sees only their sections; reviewer sees the case from review onward; tax ID visible only to AP | AP / Cyber | Yes | |
| D3 | Workflow | Admin builds a request workflow with typed fields; published definitions can't be edited, only retired and replaced | Business owner | No | |
| D4 | Workflow | **First qualified responder**: any holder of the role completes the step; others can't afterwards | Business owner | Yes | |
| D5 | Workflow | **Designated individual**: only the named person is assigned and notified | Business owner | Yes | |
| D6 | Workflow | **All required approvers**: every holder must approve; one "No" decides; nobody can respond twice | Business owner | Yes | |
| D7 | Workflow | Non-assignees, other employees and requesters can't complete steps; double-clicks don't create duplicate runs or decisions | Cyber | Yes | |
| D8 | Forms | Request-form drafts autosave; submitted forms can be amended with a reason, and the original revision is preserved | Business owner | No | |
| **E** | **Documents and records** | | | | |
| E1 | Documents | Legal uploads a real flattened PDF, previews it, places fields by click, and signers sign in order | Legal | Yes | |
| E2 | Documents | Every revision's PDF retrievable; hashes shown; only participants and High Admin can see it | Legal / Cyber | Yes | |
| E3 | Records | JSON and PDF exports work, contain only what the user may see, and are recorded in export outcomes | Records owner | No | |
| E4 | Audit | High Admin filters the Audit Explorer by actor and action; access denials appear | Cyber | No | |
| **F** | **Not in scope: confirm they stay off** | | | | |
| F1 | Safety forms | BOL, JSA and Safe Work Permit remain unavailable (listed as pending approval) | HSE | Yes | |
| F2 | Logistics | Logistics is disabled; no Ignition, HiveMQ or Samsara dependency | IT | Yes | |
| F3 | Notifications | No email or Teams messages are sent unless a channel was approved and configured | IT | Yes | |

**Sign-off:** Operations ____ · AP/Vendor ____ · Legal ____ · HSE ____ · Cyber ____ · IT ____

Passing this checklist permits a **controlled pilot**, not general rollout. The open items in `UNRESOLVED-REQUIREMENTS.md` must be decided first.

## Additional operational enhancement acceptance

| Check | Owner | Stop for pilot? |
|---|---|---|
| Search respects source access and mandatory notice gate; inaccessible titles and private vendor fields never match | Cyber | Yes |
| Site history matches approved mapping and shows snapshot age; no stale data interpreted as live status | Operations | Yes |
| Feedback is private to reporter and High Admins; one record after a retry | Cyber / IT | Yes |
| Decision evidence references exact source revision; access remains source-scoped; outcome preserves original revision | Operations / Cyber | Yes |
| Briefing and overdue items reflect actual assigned records; no fabricated metrics | Operations | Yes |
| Both new browser regression checks pass on pinned dependencies | IT | Yes |

See `OPERATIONAL-ENHANCEMENTS.md` for the remaining functional release gates. This checklist authorizes an isolated pilot only after its stop conditions pass; it does not declare all operational features implemented.
