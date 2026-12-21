import {
  $,
  esc,
  state,
  by,
  name,
  locName,
  ops,
  manage,
  admin,
  centralDate,
  centralToday,
  addDays,
  weekday,
  fromCentralInput,
  TZ,
} from "./core.js";
import { card, button, primary, head, tabs, recordTable, empty } from "./components.js";
import { safetyPanel, safetyManagement } from "./safety.js";
import { helpCenter } from "./help-center.js";

export const label = (key) =>
  ({
    ap: "Accounts payable",
    high_admin: "High administrator",
    vendor_reviewer: "Vendor reviewer",
    sop: "SOP",
    shift_log: "Shift log",
    working: "Working board",
    safety_form: "Safety and transport",
  })[key] || key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ");

const about = {
  work_order: "Report a maintenance issue for a site or asset and set the priority.",
  equipment_request: "Request equipment for a site. Include the quantity and date needed.",
  parts_request: "Identify a part, the quantity required and where it needs to go.",
  roll_off_swap: "Schedule a container exchange and add site instructions.",
  general: "Send a request that falls outside the categories above.",
};

export function forms() {
  const mine = state.records.filter(
    (r) => ["form", "safety_form", "workflow_run"].includes(r.kind) && r.owner === state.me.email,
  );
  const drafts = mine.filter((r) => r.state === "draft" || r.state === "returned");
  const title =
    head("Forms", "Start a request, return to a draft or check a submission.") +
    tabs(["Available forms", "My drafts", "My submissions"]);
  if (state.tab === "My drafts")
    return (
      title +
      card(
        "My drafts",
        recordTable(
          drafts,
          (r) => button("Continue", r.kind === "safety_form" ? "safety-edit" : "edit", r.id),
          "Your saved forms will appear here.",
        ),
      )
    );
  if (state.tab === "My submissions")
    return (
      title +
      card(
        "My submissions",
        recordTable(
          mine.filter((r) => !drafts.includes(r)),
          () => "",
          "You have no submissions yet.",
        ),
      )
    );
  const live = by("workflow_template").filter((r) => r.state === "published");
  return (
    title +
    `<div class="catalog-search"><label for="find-form">Find a form</label><input type="search" id="find-form" placeholder="Search by name, type or purpose"><span class="sub" id="form-count" aria-live="polite"></span></div>` +
    safetyPanel() +
    `<section class="section form-group"><h2>Operations & requests</h2><div class="tiles">${Object.entries(
      state.cat.forms,
    )
      .map(([key, f]) => {
        const draft = drafts.find((r) => r.payload.form_type === key);
        return `<article class="card form-tile"><h3>${esc(f.title)}</h3><p>${esc(about[key] || "Complete and submit this form.")}</p><div class="row">${primary("Open form", "form", key)}${draft ? button("Resume draft", "edit", draft.id) : ""}</div></article>`;
      })
      .join(
        "",
      )}<article class="card form-tile"><h3>Vendor onboarding</h3><p>Request a new vendor and assign the people completing each section.</p>${button("Request vendor", "new-vendor")}</article></div></section>` +
    (live.length
      ? `<section class="section form-group"><h2>Published workflows</h2><div class="tiles">${live.map((r) => `<article class="card form-tile"><h3>${esc(r.title)}</h3>${button("Start request", "workflow-start", r.id)}</article>`).join("")}</div></section>`
      : "") +
    safetyManagement()
  );
}
export function bindCatalog() {
  const input = $("#find-form") || $("#find-help");
  if (!input) return;
  document.querySelectorAll("[data-help-jump]").forEach((el) => el.addEventListener("click", () => {
    if (input.value) { input.value = ""; input.dispatchEvent(new Event("input")); }
    document.getElementById("help-" + el.dataset.helpJump)?.scrollIntoView({ block: "start", behavior: "smooth" });
  }));
  const update = () => {
    const q = input.value.trim().toLowerCase();
    const items = [...document.querySelectorAll(".form-tile,.qa")];
    let n = 0;
    for (const item of items) {
      item.hidden = !item.textContent.toLowerCase().includes(q);
      if (!item.hidden) n++;
      if (item.matches(".qa") && q) item.open = !item.hidden;
    }
    for (const group of document.querySelectorAll(".form-group"))
      group.hidden = !group.querySelector(".form-tile:not([hidden])");
    for (const group of document.querySelectorAll(".p3-help-section"))
      group.hidden = !group.querySelector(".qa:not([hidden])");
    $("#form-count").textContent = q ? (n ? `${n} found` : "No matches. Try another term.") : "";
  };
  input.addEventListener("input", update);
}

export function startCenter() {
  return helpCenter();
}

// Retained legacy implementation is replaced by the searchable module handbook.
export function legacyStartCenter() {
  const guides = [
    ["Start here", "Check tasks, signatures and notices for your account.", "My Work"],
    ["Daily workflow", "Choose a form or resume the latest saved draft.", "Forms"],
    ...(ops()
      ? [["Shift work", "Record events, review coverage and hand over to the next crew.", "Control Room"]]
      : []),
    ...(admin() ? [["Admin setup", "Review employee access and approved site mappings.", "Administration"]] : []),
  ];
  const questions = [
    [
      "Where is the Safe Work Permit?",
      "Open Forms and choose Safe Work Permit in Safety and transport. You can review the reference while approval is pending. Only a published revision can be issued.",
      "Forms",
    ],
    [
      "Where did my draft go after a refresh?",
      "Open My Work and find My drafts. Check the save indicator before leaving the device. Unsent edits marked This tab are recoverable here until sign-out or tab closure.",
      "My Work",
    ],
    [
      "How do I request a vendor?",
      "Choose Request vendor, assign each section, reviewer and accounts payable, then track progress in Requests.",
      "Requests",
    ],
    [
      "How do I find a submitted form?",
      "Open Records & Archive and filter by title, type or ID. Use History for earlier revisions.",
      "Records & Archive",
    ],
    [
      "How do I sign an agreement?",
      "Open your assigned document, review the actual PDF, then choose Review and sign for your field. A saved name is separate from consent.",
      "Documents",
    ],
    [
      "How do I request coverage?",
      "Open Job Board, find your upcoming shift and choose Request coverage. A supervisor awards coverage and updates the schedule.",
      "Job Board",
    ],
    ...(ops()
      ? [
          [
            "How do I start a shift or a handover?",
            "Open Control Room. Your shift begins at the scheduled time. Under Handovers choose your published shift. If it is missing, check Schedule and contact a supervisor.",
            "Schedule",
          ],
          [
            "Where do I find equipment history?",
            "Choose Site & asset history, pick the site, then narrow the observations to an asset. A site-wide entry can be recorded without equipment.",
            "Control Room",
          ],
        ]
      : []),
    ...(manage()
      ? [
          [
            "How do I import shifts?",
            "Download the Excel template on Schedule. Use one row per site assignment, Central time and three qualified operators per shift. Validate the file, review the preview and publish.",
            "Schedule",
          ],
        ]
      : []),
    ...(admin()
      ? [
          [
            "Launch checklist",
            "Check each user’s roles, site mappings, shift coverage and published form revisions. Walk through submission, review and archive with the assigned roles in staging.",
            "Administration",
          ],
          [
            "Who can change an employee’s roles?",
            "A High Administrator can edit an employee and check multiple roles. A pending company sign-in must be linked before access is enabled.",
            "Administration",
          ],
        ]
      : []),
  ];
  return (
    head("Start Center", "Daily workflows and frequently asked questions.", button("Send feedback", "send-feedback")) +
    `<div class="tiles">${guides.map(([t, d, p]) => `<article class="card form-tile-guide"><h2>${t}</h2><p>${d}</p>${button(p, "go", p)}</article>`).join("")}</div>
   <section class="section card"><div class="catalog-search"><label for="find-help">Search help</label><input type="search" id="find-help" placeholder="Try schedule, approvals or drafts"><span id="form-count" aria-live="polite"></span></div>
   ${questions.map(([q, a, d]) => `<details class="qa"><summary>${q}</summary><p>${a}</p>${button(d, "go", d)}</details>`).join("")}</section>`
  );
}

const clock = (x) =>
  new Date(x).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00 ", " ");
const sortAt = (r) => Date.parse(r.payload.start || r.payload.due);
export function calendar(work = false) {
  const anchor = state.day || centralToday(),
    today = centralToday();
  const month = anchor.slice(0, 7),
    first = month + "-01";
  const n = state.view === "Week" ? 7 : state.view === "Month" ? 42 : 1;
  const start = n === 7 ? addDays(anchor, -weekday(anchor)) : n === 42 ? addDays(first, -weekday(first)) : anchor;
  const site = work ? state.controlSite : null;
  const matchesSite = (r) => !site || (r.kind === "shift" ? r.payload.assignments.some((a) => a.locations.includes(site)) : !r.payload.location || r.payload.location === site);
  const all = [...by("shift"), ...by("duty")].filter((r) => r.state !== "cancelled" && (!work || r.state !== "draft") && matchesSite(r));
  const tasks = work ? [...by("calendar"), ...by("task")].filter((r) => r.state === "submitted" && matchesSite(r)) : [];
  const open = work ? by("coverage").filter((r) => r.state === "published") : [];
  const loose = tasks.filter((r) => !r.payload.due);
  const days = Array.from({ length: n }, (_, i) => {
    const day = addDays(start, i),
      from = Date.parse(fromCentralInput(day + "T00:00")),
      to = Date.parse(fromCentralInput(addDays(day, 1) + "T00:00"));
    const items = [
      ...all.filter((r) => sortAt(r) < to && Date.parse(r.payload.end) > from),
      ...tasks.filter((r) => r.payload.due && (r.kind === "calendar" && r.payload.event_end ? Date.parse(r.payload.due) < to && Date.parse(r.payload.event_end) >= from : centralDate(r.payload.due) === day)),
    ].sort((a, b) => sortAt(a) - sortAt(b));
    const dayLabel = new Date(day + "T12:00:00Z").toLocaleDateString("en-US", {
      timeZone: "UTC",
      weekday: "short",
      day: "numeric",
      month: n === 42 ? undefined : "short",
    });
    const chips = items
      .map((r) => {
        const p = r.payload,
          shift = r.kind === "shift",
          period = shift || r.kind === "duty";
        const coverage = shift && open.find((c) => c.payload.shift_id === r.id);
        const own = shift && p.assignments.some((a) => a.email === state.me.email);
        const who = shift
          ? p.assignments
              .map((a) => name(a.email) + (n === 1 ? " · " + a.locations.map(locName).join(", ") : ""))
              .join(n === 1 ? " / " : ", ")
          : r.kind === "duty"
            ? name(p.email)
            : r.audience.map(name).join(", ");
        const when = period
          ? sortAt(r) < from
            ? "Until " + clock(p.end)
            : clock(p.start) + " – " + clock(p.end) + (Date.parse(p.end) > to ? " +1" : "")
          : clock(p.due);
        const kind = shift
          ? p.shift_type + " shift"
          : r.kind === "calendar"
            ? "Event"
            : r.kind === "duty"
              ? p.category
              : "Task";
        return `<article class="shiftchip ${p.shift_type === "Night" ? "night" : !period ? "eventchip" : ""} ${r.state === "draft" ? "draftchip" : ""}">
      <b>${esc(kind)}${r.state === "draft" ? " · Draft" : r.state === "completed" ? " · Done" : ""}</b>
      <span>${esc(when)}</span>${shift && r.title === kind + " · " + centralDate(p.start) ? "" : `<strong>${esc(r.title)}</strong>`}${who ? `<span>${esc(who)}</span>` : ""}
      ${button("View", "open", r.id, 'class="chipbutton"')}
      ${coverage ? button("Open coverage", "go", "Job Board", 'class="chipbutton"') : own && r.state === "published" && sortAt(r) > Date.now() ? button("Request coverage", "coverage", r.id, 'class="chipbutton"') : ""}</article>`;
      })
      .join("");
    return `<div class="calcell ${day === today ? "today" : ""} ${n === 42 && day.slice(0, 7) !== month ? "outside" : ""}" data-day="${day}"><div class="datebar">${button(dayLabel, "day-focus", day, 'class="datebutton"')}${manage() ? button("+", "day-shift", day, `class="datebutton" aria-label="Create shift on ${day}"`) : ""}</div>${chips || (n === 1 ? '<p class="sub">No work scheduled</p>' : "")}</div>`;
  }).join("");
  const title = new Date(anchor + "T12:00:00Z").toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  });
  return (
    `<section class="card"><div class="calendar-bar"><div class="row">${button("Previous", "calendar-prev")}${button("Today", "calendar-today")}${button("Next", "calendar-next")}<h2>${esc(title)}</h2></div><div class="row">${["Day", "Week", "Month"].map((v) => button(v, "calendar-view", v, `class="${v === state.view ? "primary" : ""}" aria-pressed="${v === state.view}"`)).join("")}</div></div>
  <p class="sub">Central time · Select a date to see the day’s work.${manage() ? " Use + to schedule a shift." : ""}</p>
  ${state.workspaceTruncated ? '<p class="notice">Only recently updated records are loaded. Check the archive before assuming a day is open.</p>' : ""}
  <div class="cal-scroll"><div class="${n === 1 ? "daily" : "calendar-grid"} section">${days}</div></div></section>` +
    (loose.length ? card("Work without a date", recordTable(loose)) : "")
  );
}
export function reports(kinds) {
  const groups = kinds.map((k) => [k, by(k)]).filter(([, rows]) => rows.length);
  return (
    head(
      "Data & Reports",
      "Open records and review activity you have access to.",
      (manage()
        ? button("Supervisor report", "supervisor-report") + button("Integration health", "integration-health")
        : "") + button("Search records", "workspace-search"),
    ) +
    card(
      "Available records",
      groups
        .map(
          ([kind, rows]) =>
            `<div class="listrow"><div class="grow"><b>${esc(label(kind))}</b><p>${rows.length} loaded</p></div>${button("View records", "dataset", kind)}</div>`,
        )
        .join("") || empty("Your records will appear here as work is saved."),
    )
  );
}
export function launchShift() {
  return `<div class="row">${manage() ? primary("Create shift", "new-record", "shift") : ""}${button("View schedule", "go", "Schedule")}${button("Job Board", "go", "Job Board")}</div>`;
}
