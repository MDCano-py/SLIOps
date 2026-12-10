// Record editor: one form builder and one payload collector shared by submit and autosave.
import {
  $,
  esc,
  state,
  by,
  people,
  locations,
  toCentralInput,
  fromCentralInput,
  manage,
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
  modal,
  close,
  onClose,
  toast,
  mutate,
  Autosaver,
} from "./components.js";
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

export function entryForm(k, r = null, amendment = false) {
  const p = r?.payload || {};
  let b = "";
  if (k === "shift_log") {
    b =
      select("Location (all active sites)", "location", locations(), p.location) +
      `<div><label for="asset_id">Equipment (MaintainX)</label><select id="asset_id" name="asset_id" data-selected="${esc(p.asset_id || "")}">
        <option value="">Location-wide observation</option></select><p class="hint" id="assetstatus">
          </p>
        </div>` +
      select("Category", "category", state.cat.categories, p.category || "Operations") +
      select("Priority", "priority", ["Normal", "High", "Critical"], p.priority || "Normal") +
      field("Event start (Central)", "start", toCentralInput(p.start || new Date()), "datetime-local", true) +
      field("Event end (blank = ongoing)", "end", p.end ? toCentralInput(p.end) : "", "datetime-local") +
      field("Summary", "summary", p.summary, "text", true) +
      area("Detailed observation", "details", p.details, true) +
      select("Assignees", "assignees", people("operator"), p.assignees || [], { multiple: true });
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
        select("Assigned locations", "locations" + i, locations(), a.locations || [], { multiple: true });
    }
  } else if (k === "handover") {
    b =
      field("Title", "title", r?.title || "Shift handover", "text", true) +
      `<input type="hidden" name="shift_id" value="${esc(p.shift_id)}">` +
      state.cat.handover.map((x, i) => area(x, "section" + i, p.sections?.[x] || "")).join("") +
      `<div class="wide"><h3>Work orders</h3><div id="woRows">${(p.work_orders || []).map((x) => rowFields("wo", x)).join("")}</div>${button("Add work order", "add-wo")}</div>` +
      `<div class="wide"><h3>Unit conditions</h3><div id="unitRows">${(p.unit_conditions || []).map((x) => rowFields("unit", x)).join("")}</div>${button("Add unit condition", "add-unit")}</div>`;
  } else if (k === "form") {
    const f = state.cat.forms[p.form_type];
    b =
      `<input type="hidden" name="form_type" value="${esc(p.form_type)}">` +
      f.fields.map((x, i) => area(x, "f" + i, p.fields?.[x] || "")).join("");
  } else {
    b =
      field("Title", "title", r?.title, "text", true) +
      (k === "note" ? select("Type", "type", state.cat.notes, p.type || "Operational note") : "") +
      area("Details", "body", p.body, true) +
      (k === "note" ? noticeAudience(p) : "") +
      select("Assignees", "assignees", people("operator"), p.assignees || [], { multiple: true }) +
      (k === "task" || k === "calendar"
        ? field("Due / event time (Central)", "due", p.due ? toCentralInput(p.due) : "", "datetime-local")
        : "");
  }
  const fin = final(k);
  const draftable = !amendment && k !== "shift_log" && (!r?.id || r.state === "draft");
  return `<form class="entry fieldgrid" data-kind="${esc(k)}" data-id="${esc(r?.id || "")}" data-revision="${r?.revision || ""}" data-key="${newKey()}" ${amendment ? 'data-amend="1"' : ""}>${b}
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
    const mandatory = f.querySelector("#type")?.value === "Mandatory notice";
    box.hidden = !mandatory;
    const all = f.querySelector("[name=audience_mode]:checked")?.value === "all_operators";
    box.querySelector("[data-confirm-all]").hidden = !(mandatory && all);
    const assignees = f.querySelector("#assignees");
    if (mandatory && all && assignees) for (const o of assignees.options) o.selected = false;
    if (assignees) assignees.disabled = mandatory && all;
  };
  f.addEventListener("change", update);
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
    title = a.summary;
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
      ...(k === "note" ? { type: a.type } : {}),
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
  const id = f.dataset.id;
  const body = { ...collect(f), state: recordState, ...(id ? { revision: Number(f.dataset.revision) } : {}) };
  const r = id ? await put("/records/" + id, body) : await post("/records", body, { key: f.dataset.key });
  f.dataset.id = r.id;
  f.dataset.revision = r.revision;
  return upsert(r);
}

const recState = (id) => state.records.find((r) => r.id === id)?.state;

export function attachForms() {
  for (const f of document.querySelectorAll("form.entry:not([data-bound])")) {
    f.dataset.bound = "1";
    f.addEventListener("submit", submitEntry);
    bindNoticeAudience(f);
    if (f.dataset.kind === "shift_log") {
      const location = f.querySelector("#location");
      location.addEventListener("change", () => loadAssets(f));
      loadAssets(f, f.querySelector("#asset_id").dataset.selected);
    }
    if (
      ["handover", "form"].includes(f.dataset.kind) &&
      !f.dataset.amend &&
      (!f.dataset.id || recState(f.dataset.id) === "draft")
    ) {
      // Handover and request-form drafts autosave continuously until submitted.
      const saver = new Autosaver(() => persist(f, "draft"), f.querySelector(".autosave"));
      f.autosaver = saver;
      f.addEventListener("input", () => saver.touch());
      f.addEventListener(
        "click",
        (e) => e.target.closest("[data-act=remove-row],[data-act=add-wo],[data-act=add-unit]") && saver.touch(),
      );
      onClose(() => (f.isConnected ? saver.flush() : undefined));
    }
  }
  $("#filter")?.addEventListener("submit", (e) => {
    e.preventDefault();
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
      const f = $("form.entry");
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
  picker.innerHTML = '<option value="">Location-wide observation</option>';
  status.textContent = "";
  if (!location) return;
  try {
    const r = await get("/operations/assets/" + encodeURIComponent(location));
    if (f.querySelector("#location").value !== location) return; // User moved on.
    picker.innerHTML += opt(
      r.assets.map((x) => ({ value: x.id, label: x.name })),
      selected,
    );
    status.textContent = r.snapshot
      ? "MaintainX snapshot: " + fmt(r.snapshot)
      : "MaintainX not synchronized. Location-wide reporting remains available.";
    if (selected && !r.assets.some((x) => x.id === selected)) {
      picker.innerHTML += opt([{ value: selected, label: "Previously linked asset · " + selected }], selected);
      status.textContent += " · Previous mapping requires review.";
    }
  } catch {
    if (f.querySelector("#location").value === location)
      status.textContent = "Asset discovery unavailable. Location-wide reporting remains available.";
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
    } else await persist(f, recordState);
    await close();
    await refresh();
    render();
    toast(recordState === "draft" ? "Draft saved" : "Saved and historized");
  });
}

export function handoverLauncher() {
  const s = by("shift").filter(
    (r) =>
      ["published", "completed"].includes(r.state) &&
      (manage() || r.payload.assignments.some((a) => a.email === state.me.email)),
  );
  return s.length
    ? `<form id="handover-select">${select(
        "Published shift",
        "shift_id",
        s.map((r) => ({ value: r.id, label: r.title + " · " + fmt(r.payload.start) })),
      )}<div class="btnrow"><button class="primary">Open handover</button></div></form>`
    : empty("Create and publish a shift before starting its handover.");
}

/** Generic small dialog form used by workflow actions. ``callback(fd, key)`` performs the write. */
export function formModal(title, fields, callback, done = "Saved") {
  const key = newKey();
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
