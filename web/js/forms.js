// Record editor: one form builder and one payload collector shared by submit and autosave.
import {
  $,
  esc,
  state,
  by,
  people,
  locations,
  controlSites,
  toCentralInput,
  fromCentralInput,
  manage,
  ops,
  fmt,
  get,
  post,
  put,
  refresh,
  upsert,
  newKey,
} from "./core.js";
import {
  area,
  button,
  empty,
  field,
  opt,
  select,
  multiPicker,
  bindMultiPickers,
  modal,
  close,
  onClose,
  toast,
  mutate,
  Autosaver,
} from "./components.js";
import { launchShift, label } from "./workspace.js";
import { stash, snapshot, restore, forget } from "./recovery.js";
import { render, openRecord } from "./views.js";

const FINAL = { shift: "published", note: "published", sop: "published" };
const final = (k) => FINAL[k] || "submitted";
const ROW_FIELDS = {
  wo: ["wo_number", "description", "maintainx_wo_id"],
  unit: ["unit_name", "fluffed", "oberlin", "bypasses", "notes"],
};

export function rowFields(kind, p = {}) {
  return `<div class="card fieldgrid structured" data-row="${kind}">${ROW_FIELDS[kind]
    .map(
      (k) => `<div><label>${esc(k.replaceAll("_", " "))}</label><input data-key="${k}" value="${esc(p[k] || "")}">
      </div>`,
    )
    .join("")}${button("Remove row", "remove-row")}</div>`;
}

function requestControl(title, i, value = "") {
  const id = "f" + i;
  if (title === "Priority") return select(title, id, ["Normal", "High", "Critical"], value || "Normal");
  if (title === "Asset" && ops() && !state.notices.length) {
    return (
      field("Asset", id, value, "text", true).replace("<input ", '<input list="order-assets" ') +
      '<datalist id="order-assets"></datalist>'
    );
  }
  if (title === "Location") {
    const sites = state.cat.locations.map((l) => l.name);
    if (sites.length) return select(title, id, value && !sites.includes(value) ? [value, ...sites] : sites, value);
  }
  if (["Description", "Business reason", "Instructions"].includes(title)) return area(title, id, value, true);
  if (title === "Quantity") return field(title, id, value, "number", true).replace('step="any"', 'min="1" step="1"');
  return field(title, id, value, /date|Needed by|Required by/i.test(title) ? "date" : "text", true);
}
export function entryForm(k, r = null, amendment = false) {
  const p = r?.payload || {};
  let b = "";
  if (k === "shift_log") {
    b =
      select("Site", "location", locations(), p.location || state.controlSite) +
      `<div><label for="asset_id">Equipment <span class="sub">· optional</span></label><select id="asset_id" name="asset_id" data-selected="${esc(p.asset_id || "")}"><option value="">Entire site</option></select>
        <p class="hint" id="assetstatus" aria-live="polite"></p></div>` +
      field("Summary", "summary", p.summary, "text", true) +
      select("Category", "category", state.cat.categories, p.category || "Operations") +
      area("Observation", "details", p.details, true) +
      field("Started · Central", "start", toCentralInput(p.start || new Date()), "datetime-local", true) +
      field("Ended · leave blank if ongoing", "end", p.end ? toCentralInput(p.end) : "", "datetime-local") +
      select("Priority", "priority", ["Normal", "High", "Critical"], p.priority || "Normal") +
      multiPicker("Assign follow-up", "assignees", people("operator"), p.assignees || [], { selectAll: true });
  } else if (k === "shift") {
    const slots = state.cat.policy.shift_operators;
    b =
      field("Title", "title", r?.title, "text", true) +
      select("Shift type", "shift_type", ["Day", "Night"], p.shift_type || "Day") +
      field("Start (Central)", "start", toCentralInput(p.start || new Date()), "datetime-local", true) +
      field("End (Central)", "end", toCentralInput(p.end || Date.now() + 12 * 3600000), "datetime-local", true) +
      `<p class="wide hint">Publishing requires exactly ${slots} operators, each with their own locations. Save a draft while staffing is incomplete. Started shifts cannot be changed.</p>`;
    for (let i = 0; i < slots; i++) {
      const a = p.assignments?.[i] || {};
      b +=
        select(`Operator ${i + 1}`, "operator" + i, people("operator"), a.email || "", { optional: true }) +
        multiPicker("Assigned locations", "locations" + i, locations(), a.locations || [], { selectAll: true });
    }
  } else if (k === "handover") {
    const shift = by("shift").find((s) => s.id === p.shift_id);
    const crew = shift?.payload.assignments || [];
    const departure = crew.filter((a) => manage() || a.email === state.me.email);
    const receiving = new Map();
    if (shift) {
      const next = by("shift").filter((s) => s.state === "published" && s.payload.start >= shift.payload.end)
        .sort((a, b) => a.payload.start.localeCompare(b.payload.start));
      for (const site of new Set(departure.flatMap((a) => a.locations))) {
        const first = next.find((s) => s.payload.assignments.some((a) => a.locations.includes(site)));
        for (const a of first?.payload.assignments || []) if (a.locations.includes(site)) receiving.set(a.email, a);
      }
    }
    const contactOption = (a) => ({ value: a.email, label: `${state.cat.users.find((u) => u.email === a.email)?.name || a.email} · ${a.locations.map((id) => state.cat.locations.find((l) => l.id === id)?.name || id).join(", ")}` });
    b =
      field("Title", "title", r?.title || "Shift handover", "text", true) +
      `<input type="hidden" name="shift_id" value="${esc(p.shift_id)}">` +
      (shift ? `<div class="wide card"><h3>Scheduled handover context</h3><p>${esc(shift.payload.shift_type)} shift · ${esc(fmt(shift.payload.start))} to ${esc(fmt(shift.payload.end))}</p>${crew.map((a) => `<p>${esc(state.cat.users.find((u) => u.email === a.email)?.name || a.email)} · ${esc(a.locations.map((id) => state.cat.locations.find((l) => l.id === id)?.name || id).join(", "))}</p>`).join("")}<p class="hint">Review the departing / incoming operators and prefilled conditions below before submitting.</p></div>` : `<p class="wide hint">Shift details unavailable in the loaded workspace. Confirm the selected shift before submitting.</p>`) +
      select("Departing operator", "departing_operator", departure.map(contactOption), p.departing_operator || (departure.length === 1 ? departure[0].email : ""), { optional: true, placeholder: "Choose scheduled operator" }) +
      select("Incoming operator", "incoming_operator", [...receiving.values()].map(contactOption), p.incoming_operator || "", { optional: true, placeholder: receiving.size ? "Choose next scheduled operator" : "No next published assignment" }) +
      state.cat.handover.map((x, i) => area(x === "OOS Equipment and Devices" ? "OOS equipment and devices (mechanical / buckets)" : x, "section" + i, p.sections?.[x] || "")).join("") +
      `<div class="wide"><h3>Work orders</h3><div id="woRows">${(p.work_orders || []).map((x) => rowFields("wo", x)).join("")}</div>${button("Add work order", "add-wo")}</div>` +
      `<div class="wide"><h3>Unit conditions</h3><div id="unitRows">${(p.unit_conditions || []).map((x) => rowFields("unit", x)).join("")}</div>${button("Add unit condition", "add-unit")}</div>`;
  } else if (k === "form") {
    const f = state.cat.forms[p.form_type];
    b =
      `<input type="hidden" name="form_type" value="${esc(p.form_type)}">` +
      f.fields.map((x, i) => requestControl(x, i, p.fields?.[x])).join("");
  } else {
    b =
      field("Title", "title", r?.title, "text", true) +
      (k === "note" ? select("Type", "type", state.cat.notes, p.type || "Operational note") : "") +
      (["note", "working", "task", "sop", "calendar"].includes(k) ? `<div class="wide" data-station-field>${select("Station scope", "location", [...controlSites(), ...(p.location && !controlSites().some((l) => l.value === p.location) ? [{ value: p.location, label: state.cat.locations.find((l) => l.id === p.location)?.name || p.location }] : [])], p.location ?? (r?.id ? "" : state.controlSite || ""), { optional: true, placeholder: "Global / not station-specific" })}</div>` : "") +
      (k === "working" ? select("Board kind", "board_kind", ["non_routine", "pressing_point", "work_order", "operating_issue"].map((value) => ({ value, label: value.replaceAll("_", " ") })), p.board_kind || "operating_issue") : "") +
      (k === "note" ? select("Urgency", "urgency", ["Normal", "Attention", "Urgent", "High", "Critical"], p.urgency || "Normal") : "") +
      (["working", "task"].includes(k) ? select("Priority", "priority", ["Normal", "Attention", "Urgent", "High", "Critical"], p.priority || "Normal") : "") +
      (["note", "working"].includes(k) ? `<label class="wide"><input type="checkbox" name="pinned" value="yes" ${p.pinned ? "checked" : ""}> Pin to board</label>` : "") +
      (k === "working" ? field("Affected units", "affected_units", p.affected_units || "") : "") +
      (k === "sop" ? field("Revision identifier", "procedure_revision", p.procedure_revision || "") + area("Purpose and scope", "purpose", p.purpose || "") + area("Prerequisites and safety requirements", "prerequisites", p.prerequisites || "") : "") +
      (k === "calendar" ? field("Category", "event_category", p.event_category || "") : "") +
      area(k === "sop" ? "Procedure steps" : k === "task" ? "Instructions" : k === "calendar" ? "Event notes" : "Details", "body", p.body, true) +
      (k === "working" ? area("Actions taken", "actions_taken", p.actions_taken || "") + field("Expected resolution · Central", "expected_resolution", p.expected_resolution ? toCentralInput(p.expected_resolution) : "", "datetime-local") : "") +
      (k === "note" ? `<div class="wide" data-act-due>${field("Action due · Central", "act_due", p.due ? toCentralInput(p.due) : "", "datetime-local")}</div>` + noticeAudience(p) : "") +
      multiPicker("Assignees", "assignees", people("operator"), p.assignees || [], { selectAll: true }) +
      (!people("operator").length ? `<p class="wide hint">No active enrolled operators are available. Ask an administrator to verify operator roles and identity enrollment.</p>` : "") +
      (k === "task" ? field("ETA · Central", "eta", p.eta ? toCentralInput(p.eta) : "", "datetime-local") + (r?.id ? `<p class="hint">Progress: ${esc(p.progress ?? 0)}%. Use the task progress action to update it.</p>` : `<div><label for="progress">Initial progress (%)</label><input id="progress" name="progress" type="number" min="0" max="100" step="1" value="0"></div>`) : "") +
      (k === "task" || k === "calendar"
        ? field(
            k === "calendar" ? "Event time · Central" : "Due · Central",
            "due",
            p.due ? toCentralInput(p.due) : k === "calendar" && state.day ? state.day + "T09:00" : "",
            "datetime-local",
            k === "calendar",
          )
        : "") +
      (k === "calendar" ? field("Ends · Central (optional)", "event_end", p.event_end ? toCentralInput(p.event_end) : "", "datetime-local") : "");
  }
  const fin = final(k);
  const draftable = !amendment && (!r?.id || r.state === "draft");
  return `<form class="entry fieldgrid" data-kind="${esc(k)}" data-id="${esc(r?.id || "")}" data-revision="${r?.revision || ""}" data-key="${newKey()}" ${amendment ? 'data-amend="1"' : ""}><div class="wide byline">${r?.id ? "Editing as" : "Prepared by"} <b>${esc(state.me.name)}</b> · ${esc(state.me.email)}</div>${b}
    ${amendment ? area("Reason for amendment (original revision is preserved)", "amend_reason", "", true) : ""}
    <div class="wide btnrow">${draftable ? '<button type="submit" value="draft" formnovalidate>Save draft</button>' : ""}<button type="submit" value="${fin}" class="primary">${
      amendment ? "Submit amendment" : fin === "published" ? "Publish" : "Submit"
    }</button><span class="autosave" aria-live="polite"></span></div></form>`;
}

const rows = (f, k) =>
  [...f.querySelectorAll(`[data-row="${k}"]`)].map((r) =>
    Object.fromEntries([...r.querySelectorAll("[data-key]")].map((i) => [i.dataset.key, i.value])),
  );

/** Audience controls for mandatory notices: named operators, or all operators with explicit confirmation. */
function noticeAudience(p) {
  const operators = people("operator").length;
  const mode = p.audience_mode || "";
  return `<fieldset class="wide notice-audience" data-notice-audience>
    <legend>Mandatory notice audience</legend>
    <label><input type="radio" name="audience_mode" value="selected" ${mode === "selected" ? "checked" : ""}>
      Selected operators (choose them in Assignees)</label>
    <label><input type="radio" name="audience_mode" value="all_operators" ${mode === "all_operators" ? "checked" : ""}>
      All active operators (${operators})</label>
    <label data-confirm-all hidden><input type="checkbox" class="checkbox" name="confirm_all_operators">
      I confirm this mandatory notice will block Control Room for every active operator (${operators}) until each acknowledges it.</label>
    <p class="hint">Only operators receive mandatory notices. Administrators and supervisors are not gated unless they also hold the operator role.</p>
  </fieldset>`;
}

/** Show audience controls only for mandatory notices, and the confirmation only for "all operators". */
function bindNoticeAudience(f) {
  const box = f.querySelector("[data-notice-audience]");
  if (!box) return;
  const update = () => {
    const type = f.querySelector("#type")?.value;
    const mandatory = type === "Mandatory notice";
    const actDue = f.querySelector("[data-act-due]");
    if (actDue) {
      actDue.hidden = !["Short-term ACT", "Long-term ACT"].includes(type);
      actDue.querySelector("input").disabled = actDue.hidden;
    }
    const station = f.querySelector("[data-station-field]");
    if (station) {
      station.hidden = mandatory;
      station.querySelector("select").disabled = mandatory;
    }
    box.hidden = !mandatory;
    const all = f.querySelector("[name=audience_mode]:checked")?.value === "all_operators";
    box.querySelector("[data-confirm-all]").hidden = !(mandatory && all);
    const picker = f.querySelector('[data-multipicker][data-key="assignees"]');
    if (picker) {
      picker.classList.toggle("is-disabled", mandatory && all);
      for (const input of picker.querySelectorAll('input[name="assignees"]')) {
        if (mandatory && all) input.checked = false;
        input.disabled = mandatory && all;
      }
      picker.dispatchEvent(new Event("mp:refresh"));
    }
  };
  f.addEventListener("change", (e) => {
    if (e.target.closest("[data-multipicker]") && !["type", "audience_mode"].includes(e.target.name)) return;
    update();
  });
  update();
}

/** Read a record editor into {kind,title,payload}. */
export function collect(f) {
  const k = f.dataset.kind;
  const fd = new FormData(f);
  const a = Object.fromEntries(fd);
  let title = a.title || "";
  let p;
  if (k === "shift_log") {
    p = {
      location: a.location,
      category: a.category,
      priority: a.priority,
      summary: a.summary,
      details: a.details,
      ...(a.asset_id ? { asset_id: a.asset_id } : {}),
      start: fromCentralInput(a.start),
      end: fromCentralInput(a.end),
      assignees: fd.getAll("assignees"),
    };
    title = a.summary?.trim() || "Shift event";
  } else if (k === "shift") {
    const slots = [...f.querySelectorAll("[name^=operator]")].map((x) => x.name.slice(8));
    p = {
      shift_type: a.shift_type,
      start: fromCentralInput(a.start),
      end: fromCentralInput(a.end),
      assignments: slots
        .filter((i) => a["operator" + i])
        .map((i) => ({ email: a["operator" + i], locations: fd.getAll("locations" + i) })),
    };
  } else if (k === "handover") {
    p = {
      shift_id: a.shift_id,
      departing_operator: a.departing_operator || null,
      incoming_operator: a.incoming_operator || null,
      sections: Object.fromEntries(state.cat.handover.map((x, i) => [x, a["section" + i] || ""])),
      work_orders: rows(f, "wo"),
      unit_conditions: rows(f, "unit"),
      ...(f.prefillSources ? { prefill_sources: f.prefillSources } : {}),
    };
  } else if (k === "form") {
    const form = state.cat.forms[a.form_type];
    title = form.title;
    p = { form_type: a.form_type, fields: Object.fromEntries(form.fields.map((x, i) => [x, a["f" + i] || ""])) };
  } else {
    p = {
      body: a.body,
      assignees: fd.getAll("assignees"),
      ...(["note", "working", "task", "sop", "calendar"].includes(k) ? { location: a.location || null } : {}),
      ...(k === "note" ? { type: a.type, urgency: a.urgency || "Normal", pinned: fd.has("pinned") } : {}),
      ...(k === "working" ? { board_kind: a.board_kind || "operating_issue", priority: a.priority || "Normal", pinned: fd.has("pinned"), affected_units: a.affected_units || "" } : {}),
      ...(k === "task" ? { priority: a.priority || "Normal", eta: a.eta ? fromCentralInput(a.eta) : null, ...(a.progress !== undefined ? { progress: Number(a.progress || 0) } : {}) } : {}),
      ...(k === "working" ? { actions_taken: a.actions_taken || "", expected_resolution: a.expected_resolution ? fromCentralInput(a.expected_resolution) : null } : {}),
      ...(k === "sop" ? { procedure_revision: a.procedure_revision || "", purpose: a.purpose || "", prerequisites: a.prerequisites || "" } : {}),
      ...(k === "calendar" ? { event_category: a.event_category || "", event_end: a.event_end ? fromCentralInput(a.event_end) : null } : {}),
      ...(k === "note" && ["Short-term ACT", "Long-term ACT"].includes(a.type) ? { due: a.act_due ? fromCentralInput(a.act_due) : null } : {}),
      ...(k === "note" && a.type === "Mandatory notice"
        ? { audience_mode: a.audience_mode || null, confirm_all_operators: fd.has("confirm_all_operators") }
        : {}),
      ...(a.due ? { due: fromCentralInput(a.due) } : {}),
    };
  }
  return { kind: k, title, payload: p };
}

/** Create or revise the record behind a form; keeps the form's id/revision in step. */
async function persist(f, recordState) {
  if (f.loadingAsset) await f.loadingAsset;
  const id = f.dataset.id;
  const body = { ...collect(f), state: recordState, ...(id ? { revision: Number(f.dataset.revision) } : {}) };
  if (f.assetMissing) throw new Error("Review the previous equipment selection before saving.");
  const r = id ? await put("/records/" + id, body) : await post("/records", body, { key: f.dataset.key });
  f.dataset.id = r.id;
  f.dataset.revision = r.revision;
  if (f.autosaver?.dirty) f.buffer();
  else forget(f.dataset.key);
  return upsert(r);
}

const recState = (id) => state.records.find((r) => r.id === id)?.state;

// Incomplete staffing and partial fields stay in the tab until they meet the draft contract.
function readyForDraft(f) {
  const k = f.dataset.kind;
  if (k === "form") return true;
  const fields = new FormData(f);
  if (k === "shift_log") return !!fields.get("start");
  if (!fields.get("title")?.trim()) return false;
  if (k === "handover") return true;
  if (k === "shift") {
    const operators = [],
      sites = [];
    for (let i = 0; i < state.cat.policy.shift_operators; i++) {
      const operator = fields.get("operator" + i),
        assigned = fields.getAll("locations" + i);
      if (!!operator !== !!assigned.length) return false;
      if (operator) {
        operators.push(operator);
        sites.push(...assigned);
      }
    }
    return (
      fields.get("start") &&
      fields.get("start") < fields.get("end") &&
      operators.length > 0 &&
      new Set(operators).size === operators.length &&
      new Set(sites).size === sites.length
    );
  }
  if (!fields.get("body")?.trim()) return false;
  if (
    k === "task" ||
    (k === "note" && fields.get("type") === "Mandatory notice" && fields.get("audience_mode") === "selected")
  )
    return fields.has("assignees");
  return true;
}

export function attachForms() {
  for (const f of document.querySelectorAll("form.entry:not([data-bound])")) {
    f.dataset.bound = "1";
    bindMultiPickers(f);
    f.addEventListener("submit", submitEntry);
    bindNoticeAudience(f);
    const k = f.dataset.kind;
    if (k === "form" && f.querySelector("#order-assets")) {
      const site = f.querySelector("#f0"),
        asset = f.querySelector("#f1"),
        options = f.querySelector("#order-assets");
      const refreshList = async () => {
        options.replaceChildren();
        const selected = site.value,
          matches = state.cat.locations.filter((l) => l.name === selected);
        if (matches.length !== 1) return;
        try {
          const x = await get("/operations/assets/" + encodeURIComponent(matches[0].id));
          if (site.value === selected) options.innerHTML = opt(x.assets.map((a) => a.path || a.name));
        } catch {
          asset.placeholder = "Enter equipment name";
        }
      };
      if (site?.tagName === "SELECT") {
        site.addEventListener("change", () => {
          asset.value = "";
          refreshList();
        });
        refreshList();
      }
    }
    if (k === "shift_log") {
      const location = f.querySelector("#location");
      location.addEventListener("change", () => {
        f.loadingAsset = loadAssets(f);
        f.buffer();
      });
      f.querySelector("#asset_id").addEventListener("change", () => {
        f.assetMissing = false;
      });
      f.loadingAsset = loadAssets(f, f.querySelector("#asset_id").dataset.selected);
    }
    const draftable = !f.dataset.amend && (!f.dataset.id || recState(f.dataset.id) === "draft");
    if (draftable) {
      const saver = new Autosaver(
        () => {
          f.tabOnly = !readyForDraft(f);
          if (!f.tabOnly) return persist(f, "draft");
          if (f.unprotected) throw new Error("Complete the draft before leaving. Tab recovery is unavailable.");
          return false;
        },
        f.querySelector(".autosave"),
        750,
      );
      f.autosaver = saver;
      if (f.closest("dialog")) onClose(() => (f.isConnected ? saver.flush() : undefined));
    }
    f.buffer = () =>
      stash(
        f,
        k,
        f.querySelector("[name=title]")?.value || state.cat.forms[f.elements.form_type?.value]?.title || label(k),
        snapshot(f),
        {
          form_type: f.elements.form_type?.value,
          shift_id: f.elements.shift_id?.value,
          amend: !!f.dataset.amend,
          wo: rows(f, "wo").length,
          unit: rows(f, "unit").length,
          sources: f.prefillSources,
        },
      );
    const changed = () => {
      f.buffer();
      f.autosaver?.touch();
    };
    f.addEventListener("input", changed);
    f.addEventListener("change", changed);
    f.addEventListener("click", (e) => {
      if (e.target.closest("[data-act=add-wo],[data-act=add-unit],[data-act=remove-row]")) queueMicrotask(changed);
    });
    if (f.dataset.restored) changed();
  }
  $("#filter")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await flushLog();
    } catch (err) {
      return toast(err.message);
    }
    state.filters = Object.fromEntries(new FormData(e.target));
    render();
  });
  $("#handover-select")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const shift_id = new FormData(e.target).get("shift_id");
    const r = by("handover").find((x) => x.owner === state.me.email && x.payload.shift_id === shift_id);
    if (r && r.state !== "draft") return openRecord(r);
    await mutate(async () => {
      const suggested = r ? null : await get("/operations/handovers/prefill/" + encodeURIComponent(shift_id));
      modal("Handover", entryForm("handover", r || { payload: suggested, title: "Shift handover" }));
      const f = $("#modal form.entry");
      if (suggested) {
        f.prefillSources = suggested.prefill_sources;
        f.insertAdjacentHTML(
          "afterbegin",
          `<p class="wide hint">Suggested from ${suggested.prefill_sources.length} authorized operational record(s). Review all sections before submission; work orders and unit conditions need manual verification.</p>`,
        );
      }
      attachForms();
    });
  });
}

/** Fill the equipment picker with MaintainX assets inherited by the chosen location. */
async function loadAssets(f, selected = "") {
  const location = f.querySelector("#location").value;
  const picker = f.querySelector("#asset_id");
  const status = f.querySelector("#assetstatus");
  f.assetMissing = false;
  picker.innerHTML = '<option value="">Entire site</option>';
  if (selected) picker.innerHTML += opt([{ value: selected, label: "Loading equipment…" }], selected);
  status.textContent = "";
  if (!location) return;
  try {
    const r = await get("/operations/assets/" + encodeURIComponent(location));
    if (f.querySelector("#location").value !== location) return; // User moved on.
    picker.innerHTML =
      '<option value="">Entire site</option>' +
      opt(
        r.assets.map((x) => ({ value: x.id, label: x.path || x.name })),
        selected,
      );
    status.textContent = r.snapshot
      ? "MaintainX snapshot: " + fmt(r.snapshot)
      : "MaintainX not synchronized. Location-wide reporting remains available.";
    if (selected && !r.assets.some((x) => x.id === selected)) {
      f.assetMissing = true;
      picker.innerHTML += opt([{ value: selected, label: "Previously linked asset · " + selected }], selected);
      status.textContent += " · Previous mapping requires review.";
    }
  } catch {
    if (f.querySelector("#location").value === location) {
      f.assetMissing = Boolean(selected);
      status.textContent = selected
        ? "Cannot verify previous equipment. Reload or select Entire site."
        : "Equipment unavailable. Site-wide reporting is still available.";
    }
  }
}

async function submitEntry(e) {
  e.preventDefault();
  const f = e.target;
  const recordState = e.submitter?.value || final(f.dataset.kind);
  if (recordState !== "draft" && !f.reportValidity()) return;
  await mutate(async () => {
    if (f.autosaver) await f.autosaver.flush(); // Submit on top of the latest saved draft.
    if (f.dataset.amend) {
      await post("/records/" + f.dataset.id + "/amend", {
        revision: Number(f.dataset.revision),
        payload: collect(f).payload,
        reason: new FormData(f).get("amend_reason"),
      });
    } else {
      if (f.dataset.kind === "shift") {
        const fields = new FormData(f);
        for (let i = 0; i < state.cat.policy.shift_operators; i++) {
          if (!fields.get("operator" + i) && fields.has("locations" + i))
            throw new Error("Choose an operator for each selected site.");
        }
      }
      if (recordState !== "draft" || !f.autosaver || !f.dataset.id || f.tabOnly) await persist(f, recordState);
    }
    if (f.dataset.kind === "shift_log") state.logDraft = null;
    forget(f.dataset.key);
    await close();
    await refresh();
    render();
    toast(recordState === "draft" ? "Draft saved" : recordState === "published" ? "Published" : "Record saved");
  });
}

export async function flushLog() {
  const f = $("#content form.entry[data-kind=shift_log]");
  if (f?.autosaver) await f.autosaver.flush();
}
export function restoreEntry(d) {
  const record = state.records.find((x) => x.id === d.id);
  const p = record?.payload || { form_type: d.meta.form_type, shift_id: d.meta.shift_id };
  modal("Resume · " + d.title, entryForm(d.kind, record || { payload: p }, d.meta.amend));
  const f = $("#modal form.entry");
  for (const k of ["wo", "unit"]) {
    const host = f.querySelector("#" + k + "Rows");
    if (host) host.innerHTML = Array.from({ length: d.meta[k] || 0 }, () => rowFields(k)).join("");
  }
  f.prefillSources = d.meta.sources;
  restore(f, d);
  f.dataset.restored = "1";
  attachForms();
}

export function handoverLauncher() {
  const s = by("shift")
    .filter(
      (r) =>
        ["published", "completed"].includes(r.state) &&
        (manage() || r.payload.assignments.some((a) => a.email === state.me.email)) &&
        (!state.controlSite || r.payload.assignments.some((a) => (manage() || a.email === state.me.email) && a.locations.includes(state.controlSite))),
    )
    .sort((a, b) => {
      const t = Date.now();
      const rank = (r) => (Date.parse(r.payload.start) <= t && Date.parse(r.payload.end) > t ? 0 : 1);
      return rank(a) - rank(b) || Math.abs(Date.parse(a.payload.start) - t) - Math.abs(Date.parse(b.payload.start) - t);
    });
  return s.length
    ? (manage()
        ? `<div class="row">${button("Create shift", "new-record", "shift")}${button("View schedule", "go", "Schedule")}</div>`
        : "") +
        `<form id="handover-select">${select(
          "Published shift",
          "shift_id",
          s.map((r) => ({ value: r.id, label: r.title + " · " + fmt(r.payload.start) })),
        )}<div class="btnrow"><button class="primary">Open handover</button></div></form>`
    : empty(
        manage()
          ? "Create a shift here, assign the crew and publish it to open a handover."
          : "No published shift is assigned to you. Check your schedule or contact your supervisor.",
      ) + launchShift();
}

/** Generic small dialog form used by workflow actions. ``callback(fd, key)`` performs the write. */
export function formModal(title, fields, callback, done = "Saved", key = newKey()) {
  modal(
    title,
    `<form id="generic" class="fieldgrid">${fields}<div class="wide"><button class="primary">Save</button></div></form>`,
  );
  $("#generic").onsubmit = (e) => {
    e.preventDefault();
    mutate(async () => {
      await callback(new FormData(e.target), key);
      await close();
      await refresh();
      render();
      toast(done);
    });
  };
}
