# Control Room Feature Parity Matrix — `shift-log (2).html` Reference

**Branch:** `integration/wos-maintainx-operational-intelligence`  
**Date:** 2026-12-02 (Operations meeting usability release)  
**Reference:** [`docs/control-room/shift-log (2).html`](./shift-log%20(2).html) (historical reference; Operations-approved changes below **supersede** conflicting reference interactions)  
**Operations supersession (2026-12-02):** Quick Entry Grid removed; ACT merged into Notes & MOC; Mechanical/OOS + Buckets OOS consolidated to **OOS Equipment and Devices** for new handovers; historical values retained. Do not restore removed UI solely to satisfy the prior 39-capability chrome.

**WOS targets:** PostgreSQL `cr_*` tables (migrations 015/021/023/026/027/**033**), MaintainX inventory mirror, provisioned employee emails, Hub SSO + Control Room RBAC.

## Legend

| Status | Meaning |
|---|---|
| Existing | Production path already present before this parity pass |
| Implemented | Added/wired in this parity pass |
| Partial | Behavior present; interaction fidelity or optional MX live status still differs |
| Missing | Not yet available (tracked under Remaining gaps) |

---

## Matrix

| # | Capability | Reference surface | Status | WOS implementation | Frontend | Backend | Database | Permissions | Acceptance tests |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Spreadsheet-style quick shift entry | `#qe-*` quick-entry row | **Removed (Ops-approved)** | Batch API retained for compatibility; employee UI removed | — | `POST /logs/batch` kept | historical rows preserved | `control_room_log` | UI absent; API optional |
| 2 | Customer / location / unit / category / shift filters | Filter strips | Implemented | Filter form + query params | `#crLogFilters` | `GET /logs` | indexes / filter cols | `control_room_view` | Filters AND; station scoped |
| 3 | Entries requiring acknowledgement | Ack? checkbox + unread | Implemented | `requires_ack` / follow_up + ack API | Quick entry Ack? + log ack btn | `POST /logs/:id/ack` | `cr_acknowledgements`, `requires_ack` | `control_room_acknowledge` | Append-only ack; outstanding report |
| 4 | Pressing Points / pinned notes | Sidebar `#pp*` | Implemented | Notes kind + board pin | Notes tab + board pin | notes/board APIs | `cr_station_notes`, `cr_board_items.pinned` | board_manage / log | Pinned survive shift complete |
| 5 | Non-Routine Working Board | Board col `nonroutine` | Implemented | `board_kind=non_routine` + item type | Board tab | board APIs | `board_kind`, `item_type`, `affected_units` | board_manage | Create/filter/resolve |
| 6 | Lessons Learned | Board col `lessons` | Implemented | `note_kind=lessons_learned` | Notes & MOC tab | `/notes` | `cr_station_notes` | board/supervisor | Create/list/close |
| 7 | Known Issues | Board col `known` | Implemented | `note_kind=known_issue` | Notes & MOC | `/notes` | same | board_manage | Persists across shifts |
| 8 | Management of Change | Board col `moc` | Implemented | `note_kind=moc` | Notes & MOC | `/notes` | same | supervisor/board | Optional WO fields |
| 9 | Structured station handovers | `#handoverOverlay` sections | Implemented | Section catalog + save | `#crHandoverSections` | handover + sections | `cr_handover_sections` | handover | Required keys stored |
| 10 | Departing / incoming operators | `#hoDeparting` / `#hoIncoming` | Implemented | Email fields on handover | Handover form | handover create | departing/incoming cols | handover / schedule | Provisioned emails |
| 11 | General notes | `#hoGeneralNotes` | Implemented | `outgoing_note` + section | Handover | handover | sections / note | handover | In printable view |
| 12 | Long-term ACT | `#hoLongTerm` + ACT | Implemented | `cr_act_items` horizon=long | Notes & MOC (consolidated; ACT tab removed) | `/act-items` | `cr_act_items` | task_manage | Carry across shifts |
| 13 | Short-term ACT + urgency | `#hoShortTerm` + urgent | Implemented | horizon=short + urgency | Notes & MOC | `/act-items` | urgency | task_manage | Urgency sorts first |
| 14 | Active non-routine items | Auto-include preview | Implemented | Open board filter + handover section | Board + handover section | board list | board_kind | view | Open-only filter |
| 15 | Work-order rows | `#hoWorkOrdersTable` | Implemented | Structured `cr_handover_work_orders` + UI table | `#crHoWoTable` | handover POST `work_orders` | mig 029 | handover | `handover-structured.test.js` PASS; live PG insert pending deploy |
| 16 | Mechanical / OOS | `#hoMechanical` | **Superseded** | Historical `mechanical_oos` readable; new forms use consolidated field | — | legacy sections | historical rows | handover | Display under consolidated OOS when present |
| 17 | Sub valves / bypasses | `#hoSubValves` | Implemented | Section key | Handover | sections | section_key | handover | Print round-trip |
| 18 | Buckets OOS | `#hoBuckets` | **Superseded** | Historical `buckets_oos` readable; new = **OOS Equipment and Devices** | `#oos_equipment_devices` | sections | section_key | handover | New writes consolidated |
| 19 | Flash vessel | `#hoFlash` | Implemented | Section key | Handover | sections | section_key | handover | Print round-trip |
| 20 | Safety / spills | `#hoSafety` | Implemented | Section key | Handover | sections | section_key | handover | Print round-trip |
| 21 | Unit-specific conditions | `#hoUnitsTable` | Implemented | Structured `cr_handover_unit_conditions` (Fluffed/Oberlin/Bypasses) with unit + MX snapshots | `#crHoUnitTable` | handover POST `unit_conditions` | mig 029 | handover | Unit↔station validated; snapshots preserve labels; live PG pending |
| 22 | Important information | `#hoImportant` | Implemented | Section + note kind | Handover / notes | sections/notes | both | handover | In print |
| 23 | Upcoming activities | `#hoUpcoming` | Implemented | Section + important dates | Handover + Ops Calendar tab | sections + dates API | `cr_important_dates` | handover/schedule | Dates list |
| 24 | MOCs (handover) | `#hoMocs` | Implemented | Section + notes | Handover / notes | both | both | handover/supervisor | Linked when present |
| 25 | Handover acknowledgement | Incoming ack | Existing | Ack API + UI | Ack button | `POST .../ack` | incoming_ack_* | handover | Auth actor only |
| 26 | Printable handovers | Print affordance | Implemented | Print HTML builder | Print handover btn | `GET .../print` | sections + payload | view | No secrets in print |
| 27 | Multiple task assignees | Roster multi-select | Implemented | Assignees table + CSV emails | Task form | `/tasks/:id/assignees` | `cr_task_assignees` | task_manage | All assignees listed |
| 28 | Task progress percentages | Progress select | Implemented | Progress control | Task list | `/progress` | `progress_pct` | task_manage | 0–100 clamped |
| 29 | ETA and overdue tracking | `#taskEta` | Implemented | `eta_at` + overdue badge | Task form/list | tasks | `eta_at`, due_at | task_manage/view | Overdue when past ETA/due |
| 30 | SOP management | SOPs tab | Existing | Ops SOPs module (same Hub app) | Operations → SOPs | ops-platform SOPs | `cr_sop_*`, `cr_sop_categories` | supervisor/view | Unpublished ≠ approved |
| 31 | Day/night scheduling | Calendar day modal | Existing | Schedule + coverage windows | Ops calendar + CR calendar | schedule APIs | `cr_schedule_assignments` | schedule_manage | Day/night via window + role |
| 32 | Important calendar dates | Day important list | Implemented | Dates API + CR calendar tab | `#crImportantDateForm` | `/important-dates` | `cr_important_dates` | schedule_view/manage | Station-scoped |
| 33 | Coverage requests | `#coverageOverlay` | Implemented | Coverage API + calendar tab | `#crCoverageForm` | coverage API | `cr_coverage_requests` | schedule_view/manage | Request→approve/decline |
| 34 | Supervisor dashboard | Dashboard tab | Existing + extended | Overview + roster | Supervisor tab | supervisor + reports | aggregates | supervisor | Counts + outstanding |
| 35 | Outstanding acknowledgement reports | Print dashboard | Implemented | Report + print | Print outstanding btn | `GET /reports/outstanding-acks` | join logs/acks | supervisor | Exportable/printable |
| 36 | Printable shift-log reports | `#reportBtn` | Implemented | Print payload | Printable shift log | `GET /reports/shift-log-print` | logs | view | Printable HTML |
| 37 | Station roster configuration | Settings roster | Implemented | Roster API | Supervisor roster form | `/roster` | `cr_station_roster` | setup/supervisor | Provisioned emails only |
| 38 | Supervisor configuration | Settings | Implemented | Roster role=supervisor | Roster role select | roster | same | setup/hub_admin | Does not grant portal admin |
| 39 | Entry & SOP category configuration | Settings categories | Existing | Station Setup + SOP categories | Station Setup / SOP cats | categories PUT | `cr_log_categories`, `cr_sop_categories` | setup/sop | Active catalog enforced |

## Reference interaction notes (inspected)

- Main tabs (Ops 2026-12-02): Shift Log, Working Board, Notes & MOC (includes ACT), Station Handovers, Tasks, Ops Calendar, Supervisor Dashboard.
- Shift Log is continuous station history with occurrence start/end, server submission identity/time, collapsible filters, and full-width history (no Quick Entry Grid).
- Mandatory acknowledgement-required notes gate Control Room access server-side (`CR_MANDATORY_ACK_REQUIRED`).
- Handover drafts autosave until explicit Submit; latest Day/Night submitted handovers are visible to authorized users.
- SOPs and day/night schedule editing remain in Operations Hub modules that share the same authenticated Control Room data plane.
- Prototype identity picker, theme demo, and localStorage stores are intentionally excluded.

## Test results (this reconciliation)

| Test | Result |
|---|---|
| `node --test scripts/control-room/shift-lifecycle.test.js` | PASS |
| `node --test scripts/control-room/handover-structured.test.js` | PASS |
| `npm run maintainx:test` | PASS (when run) |
| `node scripts/security/vendor-bridge-acceptance-test.js` | PASS |
| `node scripts/security/vendor-bridge-e2e-test.js` | PASS |
| Live PostgreSQL migrate 026–029 + HTTP CR suite | **Not run** (no live DB/EC2 writes) |
| Isolated browser Control Room session | **Not run** (no fake stations; staging session required) |

## Remaining gaps

1. Live MaintainX WO status refresh on board cards is optional and mapping-dependent.
2. Chemical Logistics embedded tab init remains outstanding (separate from Shift Log parity).
3. Interface screenshots and disposable-PG concurrency proof require staging (see `SCREENSHOTS.md`).
4. Schedule publication PostgreSQL harness prior failure ("No valid assignments to publish") remains an unrelated known blocker unless retested green.

## Non-goals

- Do not port prototype localStorage or demo identities.
- Do not invent production stations/employees.
- Do not treat MaintainX metadata as live process values.
- Do not auto-create shifts on view.
