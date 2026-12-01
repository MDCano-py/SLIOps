# Route / Action Inventory (active employee + vendor surfaces)

Generated during canonical audit reconciliation. Controls listed are wired handlers (not string presence alone).

## Hub shell (index.html)

| Screen | Route / hash | Primary controls | Notes |
|---|---|---|---|
| Dashboard | `#/hub-dashboard` | Request queues, shortcuts | Existing hub.js |
| Requests / My Work | hub request routes | Create, assign, complete | Existing |
| Operations Overview | `#/operations` / overview tab | Refresh, task feed, readiness | `HubUnifiedOperations` |
| Control Room | `#/operations/control-room` | Station select, shift start, logs, board, handover, tasks, notes, ACT, coverage, supervisor | `HubControlRoomUnified` — 39 parity caps |
| Schedule | `#/operations/calendar` | Date range, schedule form, swap request | Directory verify on POST |
| Chemical Logistics | `#/operations/logistics` | Refresh, CSV preview/import, filters, week plan, roster, save, publish, email, xlsx | `HubOpsLogistics.mount(#opsLogisticsRoot)` |
| SOPs | `#/operations/sops` | Ack / publish | Existing |
| Station Setup | `#/operations/setup` | MX discover/sync/suggestions, mapping forms, station/unit | Role admin still present (A34 Outstanding) |
| Analytics | `#/hub-analytics` | Charts | Placeholder panels (A29 Outstanding) |
| Legal console | `legal-console.html` | Envelope tools | Signing disabled |
| Vendor portal (public) | `vendor-portal.html` | OTP, profile draft/submit, docs token redeem, uploads gated | Independent of employee Hub |

## Chemical Logistics controls (mounted)

| Control ID | Action |
|---|---|
| `#refresh` | Status + sites + week load |
| `#preview` / `#import` | CSV validate / import |
| `#search` `#risk` `#chemical` | Filter + paginate sites |
| `#addStop` | Local draft stop (dirty) |
| `#assignSave` / `#assignClear` | Roster PUT (preserves dirty stops) |
| `#save` | PUT plan |
| `#publish` | Save-if-dirty then publish |
| `#email` / `#xlsx` | Export published plan |

## Explicitly disabled until approved

- Live SES / legal signing
- Vendor public object transport (`VENDOR_DOCUMENT_DOWNLOAD_ENABLED`)
- Vendor IaC apply
- Historical integration backlog replay
- Live MaintainX writes from WOS
