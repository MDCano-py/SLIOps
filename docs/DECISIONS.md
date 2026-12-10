# SLIOps V3 — Design decision register

December 3, 2026. Source baseline: original `sliopsCurrent12-2.zip`, especially `docs/control-room/SHIFT_LOG_FEATURE_PARITY_MATRIX.md` (39 entries) and migration 033; V2 HTML; recovered December 2 meeting requirements and latest design discussion. Newer confirmed requirements override historical UI. This is a preview reconciliation, not a production acceptance report.

| ID | Date | Disposition | Decision | Evidence | V3 coverage |
|---|---|---|---|---|---|
| CR-001 | Dec 2 | Consolidate | ACT into Notes & MOC; no separate ACT tab | Original parity matrix / meeting | Implemented in preview |
| CR-002 | Dec 2 | Retire | Quick Entry Grid removed; history retained | Original parity matrix / meeting | Absent from UI |
| CR-003 | Dec 2 | Improve | Continuous Shift Log; collapsible filters above full-width Record Shift Event and history below | Original parity matrix / meeting | Implemented in preview |
| CR-004 | Dec 2 | Extend | Occurrence start/end, submitted-by/time, HQ-Preventable and multiple assignees | Original parity matrix / meeting | Implemented in preview |
| CR-005 | Dec 2 | Consolidate | Mechanical/OOS + Buckets OOS → OOS Equipment and Devices | Original parity matrix | New form consolidated; legacy migration not simulated |
| CR-006 | Dec 2 | Improve | Mandatory notes and immediate pop-up gate Control Room per recipient | Meeting / migration 033 | Local preview gate |
| CR-007 | Dec 2 | Improve | Editable autosaved handover until submit; latest day/night accessible to supervisor | Original parity matrix / meeting | Implemented in preview |
| CR-008 | Dec 2 | Improve | Tasks (not Operator Tasks); multiple assignees, ETA and progress | Original parity matrix / meeting | Implemented in preview |
| CR-009 | Dec 2–3 | Consolidate | One schedule and Job Board; published coverage updates assignment | Meeting | Local calendar + award history; production assignment transaction pending |
| CR-010 | Dec 3 | Extend | Report outside assigned location; retain original categories | V2 feedback | Implemented in preview |
| CR-011 | Dec 2 | Preserve | Working Board; pressing points, lessons learned, known issues, MOCs, SOPs, important dates | Original parity matrix | Grouped workspaces; preview lifecycle |
| IAM-001 | Dec 2–3 | Improve | Start Center for all; effective role mapping; separate high-admin audit privilege | Meeting / V2 feedback | Local identity simulation |
| IAM-002 | Dec 2 | Preserve | Manager access for Joshua Ramsey, Dylan Flesch and Lance Erdmann; external vendor isolation and Appgate boundary | Prior recovered decisions | Production identity configuration not simulated |
| WF-001 | Dec 2–3 | Consolidate | Vendor sections 1 & 5 together; separate saved contributor state; Rebekah then AP | Meeting | Local assigned contributors and revisions; exact section schema pending |
| WF-002 | Dec 2–3 | Extend | Jordan inventory for discovery; Business Central for active vendor eligibility | Meeting | ERP verification remains unconnected |
| DOC-001 | Dec 3 | Improve | Actual document visibility; multiple identity-bound signatures, drawing, saved template, time/date | Meeting / V2 feedback | Sample signing only; immutable PDF production work pending |
| REC-001 | Dec 3 | Consolidate | All forms and submissions searchable through versioned Records & Archive | V2 feedback | Representative forms; original schema mapping pending |
| REC-002 | Dec 3 | Extend | Persist before export; hybrid JSON + original/executed PDF storage | Architecture discussion | Local JSON and print gate; binary storage pending |
| AUD-001 | Dec 3 | Extend | Historized actor actions and high-admin-only cross-user audit | V2 feedback | Local activity simulation; no production enforcement |
| UI-001 | Dec 3 | Preserve | SLIOps logo; Modern Light, Dark and Classic Microsoft | V2 feedback | Retained |
| LOG-001 | Dec 2–3 | Extend | Native logistics, driver assignment, lot traceability; 7-day usage and 200 gal reserve baseline | Lance email / Delivery Entry | Illustrative planning, no live optimization |
| DATA-001 | Dec 3 | Extend | MaintainX discovery, Power BI API, UNS, provenance and AI-ready records | Meeting / architecture | Data catalog preview; integrations pending |
| INT-001 | Dec 3 | Extend | Future Teams / Graph delegation and notifications | Architecture discussion | Local rules only; future tenant integration |
| DES-001 | Dec 3 | Consolidate | Shared records, forms, workflows, notifications, schedules, documents and exports | Architecture discussion | Preview design; actual runtime consolidation pending |

## Remaining production verification

- Full route-by-route source inventory and every historical meeting artifact have not been exhaustively reconciled. The register tracks recovered decisions; do not infer approval from a missing entry.
- Exact vendor form field ownership, live schedule assignments, station and asset mapping, ERP eligibility and external identity authorization require real-system validation.
- Restore exact published form schemas and document templates, verify immutable executed PDFs, access policies and export persistence on the server.
- Validate MaintainX, Ignition, Graph/Teams, Power BI and UNS integrations with authorized production-like credentials. No live integrations or production code changed.
- Logistics planning is illustrative; confirm tank capacities, product mappings (S200/S300), inventory ledger, payload and routing constraints.
