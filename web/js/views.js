// Page and record views. Each page is its own function in PAGES.
import {
  $,
  esc,
  state,
  by,
  rec,
  name,
  locName,
  locations,
  fmt,
  has,
  ops,
  manage,
  admin,
  unread,
  canReopen,
  centralToday,
  centralDate,
  addDays,
  weekday,
  fromCentralInput,
  post,
  get,
  upsert,
} from "./core.js";
import {
  badge,
  button,
  primary,
  card,
  head,
  empty,
  table,
  tabs,
  field,
  area,
  select,
  recordTable,
  detail,
  notificationRows,
  modal,
  onClose,
  stateBadge,
  Autosaver,
  showError,
} from "./components.js";
import { entryForm, handoverLauncher, attachForms } from "./forms.js";
import { safetyPanel, showSafetyRecord } from "./safety.js";

const KINDS = [
  "shift_log",
  "handover",
  "note",
  "task",
  "working",
  "sop",
  "calendar",
  "shift",
  "coverage",
  "form",
  "vendor",
  "document",
  "workflow_template",
  "workflow_run",
  "feedback",
  "decision_evidence",
  "duty",
  "delegation",
  "vendor_registry",
  "legacy_archive",
  "safety_form",
];

// ------------------------------------------------------------------ navigation
export function nav() {
  const groups = [
    ["WORKSPACE", ["Home", "My Work", "Requests", "Forms", "Documents", "Records & Archive"]],
    ["OPERATIONS", [...(ops() ? ["Control Room", "Schedule"] : []), "Job Board"]],
    ["RESOURCES", ["Data & Reports", "Start Center", ...(admin() ? ["Administration"] : [])]],
  ].filter(([, items]) => items.length);
  $("#nav").innerHTML = groups
    .map(
      ([g, items]) =>
        `<div class="navlabel">${g}</div>` +
        items
          .map(
            (t) =>
              `<button class="nav ${state.page === t ? "active" : ""}" data-act="go" data-id="${esc(t)}" ${state.page === t ? 'aria-current="page"' : ""}>${esc(t)}
                ${t === "My Work" && unread() ? `<span class="count">${unread()}</span>` : ""}</button>`,
          )
          .join(""),
    )
    .join("");
  $("#crumb").textContent = state.page;
  $("#bell").textContent = `Notifications (${unread()})`;
  $("#identity").textContent = state.me.name;
}

// ------------------------------------------------------------------ pages
function home() {
  const active = state.records.filter((r) => r.state === "submitted" || r.state === "published");
  const due = active.filter(
    (r) => r.audience.includes(state.me.email) && r.payload.due && r.payload.due < new Date().toISOString(),
  );
  const shifts = by("shift")
    .filter(
      (r) =>
        r.state === "published" &&
        r.payload.end >= new Date().toISOString() &&
        r.payload.assignments.some((a) => a.email === state.me.email),
    )
    .sort((a, b) => a.payload.start.localeCompare(b.payload.start))
    .slice(0, 5);
  const toSign = by("document").filter(
    (r) => r.state === "published" && r.payload.fields.some((f) => f.email === state.me.email && !f.signed_at),
  ).length;
  const vendorOpen = by("vendor").filter((r) => r.payload.stage !== "pending_erp").length;
  return (
    head(
      "Your workspace",
      "Assignments, operational records and information in one place.",
      button("Search SLIOps", "workspace-search"),
    ) +
    (state.notices.length
      ? `<div class="notice">${state.notices.length} mandatory notice(s) awaiting acknowledgement ${primary("Review notices", "notices")}</div>`
      : "") +
    (state.workspaceTruncated
      ? `<div class="notice">Workspace loaded ${esc(state.workspaceLoaded)} recent records (bounded). Use Search for older items.</div>`
      : "") +
    `<div class="grid three">${[
      ["My Work", unread()],
      ["Documents", toSign],
      ["Requests", vendorOpen],
    ]
      .map(([t, n]) => `<div class="card"><h2>${t}</h2><div class="metric">${n}</div>${button("Open", "go", t)}</div>`)
      .join("")}</div>` +
    `<div class="section grid two">${card(
      "Your upcoming shifts",
      recordTable(shifts, () => "", "No upcoming assignments in the loaded workspace."),
    )}${card(
      "Overdue assigned work",
      recordTable(due, () => "", "No overdue items in the loaded workspace."),
    )}</div>` +
    `<div class="section grid two">${card(
      "Operational workspace",
      `<p>Live records from your enrolled identity.</p>${ops() ? button("Control Room", "go", "Control Room") + button("Schedule", "go", "Schedule") : ""}
      ${button("Job Board", "go", "Job Board")}${ops() ? button("Site & asset history", "site-history") : ""}`,
    )}${card(
      "Paperwork",
      button("Forms", "go", "Forms") +
        button("Documents", "go", "Documents") +
        button("Records & Archive", "go", "Records & Archive") +
        button("Send feedback", "send-feedback"),
    )}</div>`
  );
}

function myWork() {
  const assigned = state.records.filter(
    (r) => r.audience.includes(state.me.email) && r.state !== "closed" && r.owner !== state.me.email,
  );
  const drafts = state.records.filter((r) => r.owner === state.me.email && r.state === "draft");
  return (
    head("My Work", "Assignments, drafts and notifications from shared workflows.") +
    card(
      "Pending notices",
      state.notices.length
        ? primary("Review mandatory notices", "notices")
        : empty("No outstanding mandatory notices."),
    ) +
    `<div class="section">${card(
      "Assigned to me",
      recordTable(assigned, () => "", "No assigned records."),
    )}</div>` +
    `<div class="section">${card(
      "My drafts",
      recordTable(drafts, () => "", "No unfinished drafts."),
    )}</div>` +
    `<div class="section">${card("Notifications", notificationRows())}</div>`
  );
}

function latestHandovers() {
  const rs = by("handover").filter((r) => r.state === "submitted");
  return ["Day", "Night"]
    .map((t) => {
      const r = rs.find((x) => rec(x.payload.shift_id)?.payload.shift_type === t);
      return `<div class="listrow"><div class="grow"><b>${t} shift</b><p>${r ? esc(r.title) + " · " + esc(fmt(r.updated)) : "No submitted handover"}</p>
        </div>${r ? button("View", "open", r.id) : ""}</div>`;
    })
    .join("");
}

function controlRoom() {
  if (state.notices.length)
    return (
      head("Control Room", "Mandatory notices require your acknowledgement.") +
      card("Action required", primary("Review notices", "notices"))
    );
  let h =
    head("Control Room", "Schedule-driven operations · Central time", button("Site & asset history", "site-history")) +
    tabs([
      "Overview",
      "Shift Log",
      "Working Board",
      "Notes & MOC",
      "Handovers",
      "Tasks",
      "SOPs",
      "Ops Calendar",
      ...(manage() ? ["Supervisor"] : []),
      "Reports",
    ]);
  const tab = state.tab;
  if (tab === "Overview" || tab === "Supervisor") {
    const t = new Date().toISOString();
    const active = by("shift").filter((r) => r.state === "published" && r.payload.start <= t && t < r.payload.end);
    const mine = active.flatMap((r) =>
      r.payload.assignments.filter((a) => a.email === state.me.email).map((a) => ({ ...a, shift: r })),
    );
    h += `<div class="grid two">${card(
      "Current assignment",
      mine.length
        ? mine
            .map(
              (a) => `<h3>${esc(a.shift.payload.shift_type)} shift</h3>
      <p>${esc(a.locations.map(locName).join(", "))}</p><p class="sub">Until ${esc(fmt(a.shift.payload.end))}</p>`,
            )
            .join("")
        : empty("No current published assignment."),
    )}${card(
      "Active shift coverage",
      manage()
        ? recordTable(active, () => "", "No shift is active right now.")
        : "<p>Location assignments are derived from your published schedule.</p>",
    )}</div><div class="section">${card("Latest submitted handovers", latestHandovers())}</div>`;
    if (tab === "Supervisor") {
      const openTasks = by("task").filter((r) => r.state === "submitted");
      h += `<div class="section">${button("Supervisor operational report", "supervisor-report")}</div><div class="section grid two">${card("Operational notices", recordTable(by("note").filter((r) => r.payload.type === "Mandatory notice")) + button("Acknowledgement report", "notice-status"))}
        ${card(
          "Open tasks",
          openTasks.length
            ? table(
                ["Task", "Assignees", "Progress", "Due"],
                openTasks.map((r) => [
                  esc(r.title),
                  esc(r.audience.map(name).join(", ")),
                  esc((r.payload.progress || 0) + "%"),
                  esc(fmt(r.payload.due)),
                ]),
              )
            : empty("No open tasks."),
        )}</div>`;
    }
  } else if (tab === "Shift Log") {
    const f = state.filters;
    const rs = by("shift_log").filter(
      (r) =>
        (!f.category || r.payload.category === f.category) &&
        (!f.location || r.payload.location === f.location) &&
        (!f.date || centralDate(r.payload.start) === f.date),
    );
    h +=
      `<details class="card" open><summary>Filter continuous shift log</summary><form id="filter" class="fieldgrid">${select("Category", "category", state.cat.categories, f.category || "", { optional: true })}
        ${select("Location", "location", locations(), f.location || "", { optional: true })}
        ${field("Event date (Central)", "date", f.date || "", "date")}<button>Apply filters</button>
        </form></details>` +
      `<div class="section">${card("Record Shift Event", entryForm("shift_log"))}</div>` +
      `<div class="section">${card(
        "Continuous Shift Log",
        rs.length
          ? table(
              ["Occurrence", "Location / category", "Observation", "Submitted by", "Actions"],
              rs.map((r) => [
                esc(fmt(r.payload.start)) + "<br>" + esc(r.payload.end ? fmt(r.payload.end) : "Ongoing"),
                esc(locName(r.payload.location)) +
                  (r.payload.asset_name ? " · " + esc(r.payload.asset_name) : "") +
                  "<br>" +
                  esc(r.payload.category) +
                  (r.payload.priority && r.payload.priority !== "Normal"
                    ? " " + badge(r.payload.priority, "closed")
                    : ""),
                esc(r.payload.summary) + '<br><span class="sub">' + esc(r.payload.details) + "</span>",
                esc(name(r.owner)) + "<br>" + esc(fmt(r.created)),
                button("History", "history", r.id) + button("Open", "open", r.id),
              ]),
            )
          : empty("No matching observations."),
      )}</div>`;
  } else if (tab === "Handovers") {
    h +=
      card("Create or continue handover", handoverLauncher()) +
      `<div class="section">${card("Handover history", recordTable(by("handover")))}</div>`;
  } else if (tab === "Reports") {
    h += card(
      "Historical reports",
      recordTable(state.records.filter((r) => ["shift_log", "handover", "note", "task", "shift"].includes(r.kind))),
    );
  } else {
    const kind = {
      "Working Board": "working",
      "Notes & MOC": "note",
      Tasks: "task",
      SOPs: "sop",
      "Ops Calendar": "calendar",
    }[tab];
    const canCreate = kind !== "sop" || manage();
    h += card(tab, (canCreate ? primary("New record", "new-record", kind) : "") + recordTable(by(kind)));
  }
  return h;
}

function calendar() {
  const anchor = state.day || centralToday();
  let start = anchor,
    n = 1;
  if (state.view === "Week") {
    start = addDays(anchor, -weekday(anchor));
    n = 7;
  } else if (state.view === "Month") {
    const first = anchor.slice(0, 8) + "01";
    start = addDays(first, -weekday(first));
    n = 42;
  }
  const month = anchor.slice(0, 7);
  const today = centralToday();
  const days = Array.from({ length: n }, (_, i) => {
    const day = addDays(start, i);
    const from = fromCentralInput(day + "T00:00"),
      to = fromCentralInput(addDays(day, 1) + "T00:00");
    const rs = [...by("shift"), ...by("duty")].filter(
      (r) => r.payload.start < to && r.payload.end > from && r.state !== "cancelled",
    );
    const label = new Date(day + "T12:00:00Z").toLocaleDateString("en-US", {
      timeZone: "UTC",
      weekday: state.view === "Month" ? undefined : "short",
      month: "short",
      day: "numeric",
    });
    const cls = [
      "calcell",
      day === today ? "today" : "",
      state.view === "Month" && day.slice(0, 7) !== month ? "outside" : "",
    ].join(" ");
    return `<div class="${cls}"><b>${esc(label)}</b>${rs
      .map(
        (
          r,
        ) => `<div class="shiftchip ${r.payload.shift_type === "Night" ? "night" : ""} ${r.state === "draft" ? "draftchip" : ""}">${esc(r.title)}
      ${r.state === "draft" ? " (draft)" : ""}<br>${esc(r.kind === "duty" ? name(r.payload.email) : r.payload.assignments.map((x) => name(x.email)).join(", "))}<br>${button("View", "open", r.id)}</div>`,
      )
      .join("")}</div>`;
  }).join("");
  const title = new Date(anchor + "T12:00:00Z").toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  });
  return `<div class="card"><div class="row">${button("Previous", "calendar-prev")}
    ${button("Today", "calendar-today")}${button("Next", "calendar-next")}<b>${esc(title)}</b>${["Day", "Week", "Month"].map((v) => button(v, "calendar-view", v, `class="${state.view === v ? "primary" : ""}"`)).join("")}</div>
    <p class="sub">All times are Central (America/Chicago).</p><div class="${n === 1 ? "" : "calendar-grid"} section">${days}</div>
    </div>`;
}

const schedule = () =>
  head(
    "Operations Schedule",
    "Authoritative published shifts · Day, week and month",
    manage()
      ? primary("Create shift", "new-record", "shift") +
          button("Schedule duty", "duty-new") +
          button("Import schedule CSV/XLSX", "schedule-import")
      : "",
  ) + calendar();

function jobBoard() {
  const cov = by("coverage");
  const now = new Date().toISOString();
  return (
    head("Job Board", "Request coverage, apply and award an eligible replacement.") +
    card(
      "Open coverage requests",
      cov.length
        ? cov
            .map(
              (r) =>
                `<div class="listrow"><div class="grow"><b>${esc(r.title)}</b><p>${esc(r.payload.reason)} · ${esc(name(r.owner))}</p>${stateBadge(r)} ${r.payload.applications.length} applicant(s)</div>${
                  r.state === "published" &&
                  r.owner !== state.me.email &&
                  !r.payload.applications.includes(state.me.email)
                    ? button("Apply", "apply", r.id)
                    : ""
                }${
                  manage() && r.state === "published" && r.payload.applications.length
                    ? button("Award", "award", r.id)
                    : ""
                }${button("Open", "open", r.id)}</div>`,
            )
            .join("")
        : empty("No coverage requests."),
    ) +
    `<div class="section">${card(
      "Your upcoming shifts",
      recordTable(
        by("shift").filter(
          (r) =>
            r.state === "published" &&
            r.payload.start > now &&
            r.payload.assignments.some((a) => a.email === state.me.email),
        ),
        (r) => button("Request coverage", "coverage", r.id),
        "No upcoming published shifts.",
      ),
    )}</div>`
  );
}

const forms = () =>
  head("Forms", "Structured forms and saved drafts.") +
  `<div class="grid three">${Object.entries(state.cat.forms)
    .map(([k, v]) => card(v.title, primary("Open form", "form", k)))
    .join("")}</div>` +
  `<div class="section">${card("My forms", recordTable(by("form")))}</div>` +
  safetyPanel();

const requests = () =>
  head(
    "Requests",
    "Collaborative vendor cases and submitted requests.",
    primary("Request vendor", "new-vendor") +
      (has("ap", "vendor_reviewer", "high_admin") ? button("Vendor registry", "registry-list") : "") +
      (has("ap", "high_admin")
        ? button("Record registry source", "registry-new") + button("Import registry extract", "registry-import")
        : ""),
  ) +
  card(
    "Vendor onboarding",
    recordTable(by("vendor"), (r) => button("Workspace", "vendor", r.id)),
  ) +
  `<div class="section">${card("Other requests", recordTable(by("form")))}</div>` +
  `<div class="section">${card("Workflow definitions", (admin() ? primary("Build workflow", "workflow-new") : "") + recordTable(by("workflow_template")))}</div>` +
  `<div class="section">${card("Temporary delegation", button("Delegate workflow coverage", "delegation-new") + recordTable(by("delegation")))}</div>` +
  `<div class="section">${card("Workflow requests", recordTable(by("workflow_run")))}</div>`;

const documents = () =>
  head(
    "Documents",
    "Review actual PDFs, assigned fields and signature history.",
    has("legal", "admin", "high_admin") ? primary("Prepare document", "new-document") : "",
  ) +
  card(
    "Agreements and documents",
    recordTable(by("document"), (r) => button("Review & sign", "document", r.id)),
  );

const archive = () =>
  head(
    "Records & Archive",
    "Versioned submissions, provenance and authorized export.",
    button("Search all records", "workspace-search") +
      (has("high_admin") ? button("Import reviewed legacy archive", "legacy-archive-import") : ""),
  ) +
  `<div class="card"><div class="fieldgrid"><div><label for="archivefilter">Find a record</label>
    <input id="archivefilter" placeholder="Search by title, type or ID">
    </div>${select("Type", "archivekind", KINDS, "", { optional: true })}</div><div id="archiverows">${recordTable(state.records)}</div>
    </div>`;

const dataReports = () =>
  head(
    "Data & Reports",
    "Permission-scoped datasets and integration readiness.",
    manage() ? button("Integration health", "integration-health") : "",
  ) +
  card(
    "Available datasets",
    table(
      ["Dataset", "API"],
      KINDS.map((k) => [esc(k), esc("/api/records?kind=" + k)]),
    ),
  ) +
  `<div class="section">${card("Integration configuration", "<p>Ignition 8.3, HiveMQ, Samsara, MaintainX, Snowflake and Business Central are not connected in this package. Core operations are independent of these integrations.</p>")}</div>`;

function administration() {
  let h =
    head("Administration", "Manage identities, locations and platform accountability.") +
    tabs(["Users & Roles", "Locations", ...(has("high_admin") ? ["Audit Explorer"] : [])]);
  if (state.tab === "Users & Roles") {
    const list = has("high_admin")
      ? table(
          ["Name", "Email", "Roles", "Status"],
          state.adminUsers.map((u) => [
            esc(u.name),
            esc(u.email),
            esc(u.roles.join(", ")),
            badge(u.enabled ? "Enabled" : "Disabled", u.enabled ? "published" : "closed"),
          ]),
        )
      : table(
          ["Name", "Email", "Assignable as"],
          state.cat.users.map((u) => [esc(u.name), esc(u.email), esc(u.assignable_as.join(", ") || "—")]),
        );
    h += card(
      "Enrolled employees",
      (has("high_admin")
        ? primary("Enroll / update user", "new-user")
        : '<p class="sub">Only High Administrators can view or change role assignments.</p>') + list,
    );
  } else if (state.tab === "Locations") {
    h += card(
      "Canonical site registry",
      primary("Add location", "new-location") +
        button("MaintainX discovery", "mx-discovery") +
        table(
          ["Location", "ID", "External mappings"],
          state.cat.locations.map((l) => [esc(l.name), esc(l.id), esc(JSON.stringify(l.external_ids))]),
        ),
    );
  } else {
    h += card(
      "Restricted Audit Explorer",
      `<form id="auditfilter" class="fieldgrid">${field("Actor email", "actor")}${field("Action starts with", "action", "", "text", false, "e.g. record., document., access.denied")}
        ${field("Target ID", "target")}<div class="wide btnrow">
        <button class="primary" type="submit">Load audit events</button></div></form>
          <div id="auditrows">
        </div>`,
    );
  }
  return h;
}

const startCenter = () =>
  head("Start Center", "How to use SLIOps.") +
  card(
    "Quick guide",
    "<p>My Work shows assignments, drafts and notices. Use Forms for requests, Control Room for operations, and Records & Archive for versioned records. Documents must be opened before signing. Handover drafts save automatically. All times are Central. Contact your administrator if access or location mappings are missing.</p>",
  );

const PAGES = {
  Home: home,
  "My Work": myWork,
  "Control Room": controlRoom,
  Schedule: schedule,
  "Job Board": jobBoard,
  Forms: forms,
  Requests: requests,
  Documents: documents,
  "Records & Archive": archive,
  "Data & Reports": dataReports,
  Administration: administration,
  "Start Center": startCenter,
};

export function render() {
  nav();
  $("#content").innerHTML = (PAGES[state.page] || startCenter)();
  attachForms();
  attachPageControls();
}

function attachPageControls() {
  const filterArchive = () => {
    const text = ($("#archivefilter")?.value || "").toLowerCase(),
      kind = $("#archivekind")?.value;
    $("#archiverows").innerHTML = recordTable(
      state.records.filter(
        (r) =>
          (!kind || r.kind === kind) && JSON.stringify([r.id, r.title, r.kind, r.owner]).toLowerCase().includes(text),
      ),
    );
  };
  $("#archivefilter")?.addEventListener("input", filterArchive);
  $("#archivekind")?.addEventListener("change", filterArchive);
  $("#auditfilter")?.addEventListener("submit", (e) => {
    e.preventDefault();
    state.auditQuery = new URLSearchParams([...new FormData(e.target)].filter(([, v]) => v)).toString();
    $("#auditrows").innerHTML = "";
    loadAudit().catch(showError);
  });
}

export async function loadAudit(next) {
  const q =
    state.auditQuery +
    (next ? `&before=${encodeURIComponent(next.before)}&before_id=${encodeURIComponent(next.before_id)}` : "");
  const page = await get("/admin/audit?limit=100&" + q);
  $("#auditrows .more")?.remove();
  const rows = page.items
    .map(
      (x) =>
        `<tr><td>${esc(fmt(x.at))}</td><td>${esc(x.actor)}</td><td>${esc(x.action)}</td>
          <td>${esc(x.target)}</td>
          <td><code>${esc(x.detail)}</code></td></tr>`,
    )
    .join("");
  if (!next)
    $("#auditrows").innerHTML = page.items.length
      ? table(["Time", "Actor", "Action", "Target", "Detail"], [])
      : empty("No matching audit events.");
  $("#auditrows tbody")?.insertAdjacentHTML("beforeend", rows);
  if (page.next) {
    state.auditNext = page.next;
    $("#auditrows").insertAdjacentHTML(
      "beforeend",
      `<div class="more btnrow">${button("Load more", "audit-more")}</div>`,
    );
  }
}

// ------------------------------------------------------------------ record views
const EDITABLE = ["shift", "shift_log", "note", "working", "task", "sop", "calendar", "form", "handover"];

export async function openRecord(r) {
  if (!r) return;
  if (r.kind === "vendor") return vendorView(r);
  if (r.kind === "document") return documentView(r);
  if (r.kind === "delegation") {
    const p = r.payload;
    modal(
      r.title,
      `<p>${badge(r.state)} ${esc(name(p.delegator))} → ${esc(name(p.delegate))}</p>
      <p>${esc(fmt(p.start))} – ${esc(fmt(p.end))}</p><p>${esc(p.reason || "")}</p>
      <div class="btnrow">${
        r.state === "active" && (p.delegator === state.me.email || has("high_admin"))
          ? button("Revoke", "delegation-revoke", r.id)
          : ""
      }${button("History", "history", r.id)}</div>`,
    );
    return;
  }
  if (r.kind === "safety_form") return showSafetyRecord(r);
  post("/activity", { action: "record_open", target: r.id }).catch(() => {});
  const locked =
    ["closed", "completed", "cancelled"].includes(r.state) ||
    (r.kind === "shift" && r.state === "published" && r.payload.start <= new Date().toISOString()) ||
    (r.state === "submitted" && ["form", "handover"].includes(r.kind));
  const edit = (r.owner === state.me.email || (manage() && ops())) && EDITABLE.includes(r.kind) && !locked;
  const canProgress = r.kind === "task" && r.state === "submitted" && (r.audience.includes(state.me.email) || manage());
  const canAckSop =
    r.kind === "sop" &&
    r.state === "published" &&
    !state.sopAcks.some((x) => x.id === r.id && x.revision === r.revision);
  const incoming = r.kind === "handover" && r.state === "submitted" && has("operator") && r.owner !== state.me.email;
  const acked = state.handoverAcks.some(
    (a) => a.id === r.id && a.revision === r.revision && a.email === state.me.email,
  );
  const handoverAck = incoming
    ? acked
      ? badge("Acknowledged", "published")
      : button("Acknowledge incoming handover", "handover-ack", r.id)
    : "";
  const reopen =
    r.state === "closed" && !["workflow_template", "workflow_run", "coverage"].includes(r.kind) && canReopen()
      ? button("Reopen", "reopen", r.id)
      : "";
  const amendment =
    r.state === "submitted" &&
    ["form", "handover"].includes(r.kind) &&
    (r.owner === state.me.email || (r.kind === "handover" && manage()))
      ? button("Amend submitted record", "amend", r.id)
      : "";
  const lifecycle =
    r.kind === "shift" && r.state === "published" && manage()
      ? r.payload.end <= new Date().toISOString()
        ? button("Complete shift", "shift-complete", r.id)
        : r.payload.start > new Date().toISOString()
          ? button("Cancel shift", "shift-cancel", r.id)
          : ""
      : "";
  const workflow =
    r.kind === "workflow_template"
      ? r.state === "published"
        ? button("Start request", "workflow-start", r.id) +
          (admin() ? button("Retire definition", "workflow-retire", r.id) : "")
        : r.state === "draft" && admin()
          ? button("Edit definition", "workflow-edit", r.id)
          : ""
      : r.kind === "workflow_run" && r.state === "submitted" && r.payload.current_assignees.includes(state.me.email)
        ? primary("Complete current step", "workflow-advance", r.id)
        : "";
  const recovery =
    r.kind === "workflow_run" && r.state === "submitted"
      ? (has("high_admin") ? button("Recover assignment", "workflow-recover", r.id) : "") +
        (has("high_admin") || r.owner === state.me.email || r.payload.current_assignees.includes(state.me.email)
          ? button("Escalate", "workflow-escalate", r.id)
          : "")
      : "";
  const dutyCancel =
    r.kind === "duty" && manage() && r.state === "published" && r.payload.start > new Date().toISOString()
      ? button("Cancel duty", "duty-cancel", r.id)
      : "";
  const decisionActions =
    ops() &&
    !state.notices.length &&
    r.state !== "draft" &&
    ["shift_log", "working", "task", "note", "handover"].includes(r.kind)
      ? button("Record decision", "record-decision", r.id)
      : r.kind === "decision_evidence" && r.state === "submitted" && (r.owner === state.me.email || manage())
        ? button("Record outcome", "record-outcome", r.id)
        : "";
  modal(
    r.title,
    `<p>${stateBadge(r)} ${esc(r.kind.replaceAll("_", " "))} · Revision ${r.revision} · ${esc(name(r.owner))} · ${esc(fmt(r.updated))}</p>${detail(r.payload)}<div class="btnrow">${
      edit ? button(r.state === "draft" ? "Continue draft" : "Edit", "edit", r.id) : ""
    }${canProgress ? button("Update progress", "task-progress", r.id) : ""}${
      canAckSop ? button("Acknowledge SOP", "sop-ack", r.id) : ""
    }${handoverAck}${reopen}${amendment}${lifecycle}${workflow}${recovery}${dutyCancel}${decisionActions}${button("History", "history", r.id)}
      ${button("Save PDF", "export-pdf", r.id)}${button("Export JSON", "export-json", r.id)}</div>`,
  );
}

/** Structured inputs for one vendor section (legacy free-text cases keep a textarea). */
function vendorInput(r, i) {
  const s = r.payload.sections[i];
  if (r.payload.schema_version !== 2)
    return `<textarea id="vendor-${i}" data-section="${i}">${esc(s.value)}</textarea>`;
  const values = s.value || {};
  return `<div id="vendor-${i}" data-section="${i}" class="fieldgrid">${state.cat.vendor_fields[i]
    .map((f) => {
      const key = `v${i}-${f.key}`;
      const value = values[f.key] || (f.key === "company" ? r.title : "");
      if (f.kind === "select")
        return select(f.label + (f.required ? " *" : ""), key, f.choices, value, {
          optional: true,
          placeholder: "Select…",
        });
      if (f.kind === "long") return area(f.label, key, value, f.required);
      return field(f.label, key, value, f.kind === "email" ? "email" : "text", f.required);
    })
    .join("")}</div>`;
}

/** Read a section's inputs from its own container, so a late autosave still works after the dialog closes. */
export function vendorValue(r, i, root = $("#vendor-" + i)) {
  if (r.payload.schema_version !== 2) return root.value;
  return Object.fromEntries(
    state.cat.vendor_fields[i].map((f) => [f.key, root.querySelector(`[name="v${i}-${f.key}"]`).value]),
  );
}

function vendorSectionView(r, s, i) {
  if (s.restricted)
    return '<p class="sub">Visible to the assigned contributor and, at their approval stage, the reviewer and AP.</p>';
  if (r.payload.schema_version !== 2) return `<p>${esc(s.value)}</p>`;
  const labels = Object.fromEntries(state.cat.vendor_fields[i].map((f) => [f.key, f.label]));
  const rows = Object.entries(s.value || {}).filter(([, v]) => v);
  return rows.length
    ? `<dl>${rows.map(([k, v]) => `<dt><b>${esc(labels[k] || k)}</b></dt><dd>${esc(v)}</dd>`).join("")}</dl>`
    : '<p class="sub">Not started.</p>';
}

export function vendorView(r) {
  const p = r.payload;
  const editing = (s) => s.owner === state.me.email && !s.submitted_at && p.stage === "contributors";
  modal(
    r.title,
    `<p>${badge(p.stage.replaceAll("_", " "))} Business Central: ${esc(p.erp_status)}${r.redacted ? " · Some details are restricted for your role." : ""}</p>${
      p.return_reason ? `<div class="notice">Returned: ${esc(p.return_reason)}</div>` : ""
    }${p.sections
      .map((s, i) =>
        card(
          s.label,
          `<p>Assigned: ${esc(name(s.owner))} · ${s.submitted_at ? `Submitted by ${esc(name(s.submitted_by))} · ${esc(fmt(s.submitted_at))}` : "Awaiting input"}</p>${
            editing(s)
              ? `${vendorInput(r, i)}<div class="btnrow">${primary("Submit section", "vendor-submit", r.id + "|" + i)}<span class="autosave" id="vendor-status-${i}"></span></div>`
              : vendorSectionView(r, s, i)
          }`,
        ),
      )
      .join("")}${
      (p.stage === "review" && p.reviewer === state.me.email) || (p.stage === "ap" && p.ap === state.me.email)
        ? `<div class="btnrow">${primary("Approve", "vendor-approve", r.id)}${button("Return a section", "vendor-return", r.id)}</div>`
        : ""
    }${p.stage === "pending_erp" && p.ap === state.me.email && has("ap") ? button("Record ERP evidence", "erp-evidence", r.id) : ""}<div class="btnrow">${button("History", "history", r.id)}${button("Save PDF", "export-pdf", r.id)}</div>`,
  );
  // Each section autosaves against its own version, so contributors never block each other.
  for (const el of document.querySelectorAll("#modal [data-section]")) {
    const i = Number(el.dataset.section);
    const saver = new Autosaver(
      async () => {
        const current = rec(r.id).payload.sections[i];
        upsert(
          await post(`/vendor/${r.id}/section`, {
            index: i,
            section_version: current.version || 1,
            value: vendorValue(r, i, el),
            submit: false,
          }),
        );
      },
      $("#vendor-status-" + i),
    );
    el.autosaver = saver;
    el.addEventListener("input", () => saver.touch());
    el.addEventListener("change", () => saver.touch());
    onClose(() => (el.isConnected ? saver.flush() : undefined));
  }
}

export async function documentView(r) {
  const p = r.payload;
  modal(
    r.title,
    `<p>${stateBadge(r)} Revision ${r.revision}. The original PDF and every executed revision are retained.</p>${primary("Open current PDF", "pdf-open", r.id)}${p.fields
      .map((f, i) =>
        card(
          "Signature " + (i + 1),
          `<p>${esc(f.party === "external" ? (f.name || f.email) + " (external)" : name(f.email))} · Page ${f.page} · ${f.signed_at ? esc(fmt(f.signed_at)) + " · " + esc(f.method) : "Pending"}</p>${
            f.party === "external" && !f.signed_at && r.state === "published" && has("legal", "admin", "high_admin")
              ? button("Invite external signer", "external-invite", r.id + "|" + i)
              : f.email === state.me.email && !f.signed_at && r.state === "published"
                ? button("Review and sign", "sign", r.id + "|" + i)
                : ""
          }`,
        ),
      )
      .join(
        "",
      )}<h3>Document revisions</h3><div id="docrevs">Loading…</div>${button("Record history", "history", r.id)}`,
  );
  try {
    const revs = await get(`/documents/${r.id}/revisions`);
    $("#docrevs").innerHTML = table(
      ["Revision", "When", "By", "Signatures", "File"],
      revs.map((x) => [
        esc(x.revision),
        esc(fmt(x.at)),
        esc(name(x.actor)),
        esc(x.signed.filter((s) => s.signed_at).length + " of " + x.signed.length),
        button("Open PDF", "pdf-open", r.id + "|" + x.revision) +
          `<br><span class="sub" title="SHA-256">${esc(x.sha256.slice(0, 16))}…</span>`,
      ]),
    );
  } catch (e) {
    if ($("#docrevs")) $("#docrevs").textContent = e.message;
  }
}

/** Show new mandatory notices inside an open dialog without discarding the user's editor. */
export function inlineNotices() {
  if (!$("#modal").open) return;
  let panel = $("#inline-notices");
  if (!panel) {
    panel = document.createElement("section");
    panel.id = "inline-notices";
    $("#modalerror").insertAdjacentElement("afterend", panel);
  }
  panel.innerHTML = state.notices.length
    ? `<div class="notice"><b>Mandatory notice — your editor is preserved</b><p>Acknowledge before continuing operational work.</p>${state.notices.map((n) => card(n.title, `<p>${esc(n.payload.body)}</p>${primary("Read and acknowledge", "ack-inline", n.id + "|" + n.revision)}`)).join("")}</div>`
    : "";
}

export function notices() {
  modal(
    "Mandatory acknowledgements",
    state.notices.length
      ? state.notices
          .map((n) =>
            card(
              n.title,
              `<p>${esc(n.payload.body)}</p>${primary("I have read and acknowledge", "ack", n.id + "|" + n.revision)}`,
            ),
          )
          .join("")
      : empty("No outstanding notices."),
  );
}
