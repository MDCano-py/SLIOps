// Dedicated full-page workspaces for operational request forms (not cramped generic modals).
import { $, esc, state, get, post, put, refresh, upsert, newKey } from "./core.js";
import { area, button, field, select, Autosaver, mutate, toast } from "./components.js";
import { stash, snapshot, restore, forget } from "./recovery.js";
import { render } from "./views.js";

const WORKSPACES = new Set(["work_order", "parts_request", "equipment_request", "roll_off_swap"]);
export const isRequestWorkspace = (key) => WORKSPACES.has(key);

const PRIORITIES = ["NONE", "LOW", "MEDIUM", "HIGH", "CRITICAL"];
const WO_TYPES = ["Corrective", "Preventive", "Inspection", "Project", "Other"];
const CLASSIFICATIONS = ["Mechanical", "Electrical", "Instrumentation", "Civil", "Operations", "Other"];

function siteSelect(selectedId = "") {
  return select(
    "Location",
    "location_id",
    state.cat.locations.map((l) => ({ value: l.id, label: l.name })),
    selectedId,
  );
}

function partRows(lines = [{}]) {
  return (lines.length ? lines : [{}])
    .map(
      (line, i) => `<div class="card fieldgrid structured" data-row="part" data-i="${i}">
      ${field("Part number", "part_number", line.part_number || "", "text", true)}
      ${field("Description", "part_description", line.description || "", "text", true)}
      ${field("Quantity", "quantity", line.quantity || "1", "number", true).replace('step="any"', 'min="1" step="1"')}
      ${field("Serial number", "serial_number", line.serial_number || "")}
      ${button("Remove line", "request-remove-line")}</div>`,
    )
    .join("");
}

function workspaceShell(title, subtitle, body) {
  return `<div class="request-workspace stack">
    <div class="head"><div><p class="crumb">Forms / Operations &amp; requests</p><h1>${esc(title)}</h1>
      <p>${esc(subtitle)}</p><p class="byline">Prepared by <b>${esc(state.me.name)}</b> · ${esc(state.me.email)}</p></div>
      ${button("Back to Forms", "go", "Forms")}</div>
    ${body}</div>`;
}

function photoFields(p) {
  return `<div class="wide stack"><label for="request-photos">Photographs (JPEG / PNG, up to 5 MB each)</label>
    <input id="request-photos" type="file" accept="image/jpeg,image/png" multiple>
    <p class="hint">Choose photos or use your device camera. Upload to store a private copy on the server. Selected files are also uploaded when you submit.</p>
    <button type="button" id="upload-photos">Upload selected photos</button>
    <div id="saved-photos" aria-live="polite">${photoLinks(p.photos || [], p._id, p._revision)}</div></div>`;
}

function photoLinks(photos, id, revision) {
  return photos
    .map(
      (p) =>
        `<p><a target="_blank" rel="noopener" href="/api/records/${encodeURIComponent(id)}/photos/${encodeURIComponent(p.id)}?revision=${encodeURIComponent(revision)}">${esc(p.filename)}</a> · Stored</p>`,
    )
    .join("");
}

function workOrderForm(p = {}) {
  return `<form id="request-form" class="entry stack" data-kind="form" data-form-type="work_order" data-id="${esc(p._id || "")}" data-revision="${p._revision || ""}" data-key="${newKey()}">
    <section class="card stack"><h2>1 · Where and what</h2><div class="fieldgrid">
      ${siteSelect(p.location_id || "")}
      <div><label for="asset_id">Asset</label><select id="asset_id" name="asset_id" data-selected="${esc(p.asset_id || "")}"><option value="">Entire site / unknown</option></select>
        <p class="hint" id="assetstatus" aria-live="polite">Choose a mapped site to load MaintainX assets.</p></div>
      ${select("Priority", "priority", PRIORITIES, p.priority || "MEDIUM")}
      ${select("Work order type", "work_order_type", WO_TYPES, p.work_order_type || "Corrective")}
      ${select("Maintenance classification", "classification", CLASSIFICATIONS, p.classification || "Mechanical")}
      ${field("Assigned team", "team", p.team || "")}
    </div>
      ${area("Description", "description", p.description || "", true)}
      ${area("Missing asset report", "missing_asset", p.missing_asset || "", false)}
      <p class="hint">If the asset is missing from MaintainX, describe it here so Operations can create the correct record.</p>
    </section>
    <section class="card stack"><h2>2 · Attachments</h2>
      ${photoFields(p)}
      ${area("Attachment notes", "attachment_notes", p.attachment_notes || "")}
    </section>
    <div class="btnrow"><button type="submit" value="draft" formnovalidate>Save draft</button>
      <button class="primary" type="submit" value="submitted">Submit request</button>
      <span class="autosave" aria-live="polite"></span></div>
  </form>`;
}

function partsForm(p = {}) {
  return `<form id="request-form" class="entry stack" data-kind="form" data-form-type="parts_request" data-id="${esc(p._id || "")}" data-revision="${p._revision || ""}" data-key="${newKey()}">
    <section class="card stack"><h2>1 · Request details</h2><div class="fieldgrid">
      ${siteSelect(p.location_id || "")}
      ${select("Priority", "priority", PRIORITIES, p.priority || "MEDIUM")}
      ${field("Related work order", "work_order_ref", p.work_order_ref || "")}
      ${field("Required by", "required_by", p.required_by || "", "date")}
    </div></section>
    <section class="card stack"><h2>2 · Parts</h2>
      <div id="partRows">${partRows(p.lines)}</div>
      ${button("Add part line", "request-add-part")}
      <p class="hint">Include part numbers, quantities and serials when known. Clear photos speed fulfillment.</p>
      ${photoFields(p)}
      ${area("Attachment / photo notes", "attachment_notes", p.attachment_notes || "")}
    </section>
    <div class="btnrow"><button type="submit" value="draft" formnovalidate>Save draft</button>
      <button class="primary" type="submit" value="submitted">Submit request</button>
      <span class="autosave" aria-live="polite"></span></div>
  </form>`;
}

function equipmentForm(p = {}) {
  return `<form id="request-form" class="entry stack" data-kind="form" data-form-type="equipment_request" data-id="${esc(p._id || "")}" data-revision="${p._revision || ""}" data-key="${newKey()}">
    <section class="card stack"><h2>1 · Equipment need</h2><div class="fieldgrid">
      ${siteSelect(p.location_id || "")}
      ${field("Equipment", "equipment", p.equipment || "", "text", true)}
      ${field("Quantity", "quantity", p.quantity || "1", "number", true).replace('step="any"', 'min="1" step="1"')}
      ${field("Needed by", "needed_by", p.needed_by || "", "date", true)}
      ${select("Priority", "priority", PRIORITIES, p.priority || "MEDIUM")}
    </div>
      ${area("Business reason", "business_reason", p.business_reason || "", true)}
      ${area("Attachment notes", "attachment_notes", p.attachment_notes || "")}
    </section>
    <div class="btnrow"><button type="submit" value="draft" formnovalidate>Save draft</button>
      <button class="primary" type="submit" value="submitted">Submit request</button>
      <span class="autosave" aria-live="polite"></span></div>
  </form>`;
}

function rollOffForm(p = {}) {
  return `<form id="request-form" class="entry stack" data-kind="form" data-form-type="roll_off_swap" data-id="${esc(p._id || "")}" data-revision="${p._revision || ""}" data-key="${newKey()}">
    <section class="card stack"><h2>1 · Swap details</h2><div class="fieldgrid">
      ${siteSelect(p.location_id || "")}
      ${field("Container", "container", p.container || "", "text", true)}
      ${field("Requested date", "requested_date", p.requested_date || "", "date", true)}
      ${select("Priority", "priority", PRIORITIES, p.priority || "MEDIUM")}
    </div>
      ${area("Instructions", "instructions", p.instructions || "", true)}
      ${area("Attachment notes", "attachment_notes", p.attachment_notes || "")}
    </section>
    <div class="btnrow"><button type="submit" value="draft" formnovalidate>Save draft</button>
      <button class="primary" type="submit" value="submitted">Submit request</button>
      <span class="autosave" aria-live="polite"></span></div>
  </form>`;
}

function payloadFromRecord(r) {
  const p = r?.payload || {};
  const fields = p.fields || {};
  const locName = fields.Location || "";
  const loc = state.cat.locations.find((l) => l.name === locName || l.id === p.location_id);
  return {
    _id: r?.id || "",
    _revision: r?.revision || "",
    photos: p.photos || [],
    location_id: p.location_id || loc?.id || "",
    asset_id: p.asset_id || "",
    priority: fields.Priority || p.priority || "MEDIUM",
    description: fields.Description || p.description || "",
    work_order_type: fields["Work order type"] || p.work_order_type || "Corrective",
    classification: fields.Classification || p.classification || "Mechanical",
    team: fields["Assigned team"] || p.team || "",
    missing_asset: fields["Missing asset notes"] || p.missing_asset || "",
    attachment_notes: fields["Attachment notes"] || p.attachment_notes || "",
    work_order_ref: fields["Related work order"] || p.work_order_ref || "",
    required_by: fields["Required by"] || p.required_by || "",
    lines: p.lines || [
      {
        part_number: fields["Part number"] || "",
        description: fields.Description || "",
        quantity: fields.Quantity || "1",
        serial_number: fields["Serial number"] || "",
      },
    ],
    equipment: fields.Equipment || p.equipment || "",
    quantity: fields.Quantity || p.quantity || "1",
    needed_by: fields["Needed by"] || p.needed_by || "",
    business_reason: fields["Business reason"] || p.business_reason || "",
    container: fields.Container || p.container || "",
    requested_date: fields["Requested date"] || p.requested_date || "",
    instructions: fields.Instructions || p.instructions || "",
  };
}

function collectRequest(f) {
  const type = f.dataset.formType;
  const fd = new FormData(f);
  const loc = state.cat.locations.find((l) => l.id === fd.get("location_id"));
  const locationName = loc?.name || "";
  let fields = {};
  let lines = [];
  let title = state.cat.forms[type].title;
  if (type === "work_order") {
    fields = {
      Location: locationName,
      Asset: f.querySelector("#asset_id")?.selectedOptions?.[0]?.textContent || fd.get("asset_id") || "",
      Description: fd.get("description") || "",
      Priority: fd.get("priority") || "MEDIUM",
      "Work order type": fd.get("work_order_type") || "",
      Classification: fd.get("classification") || "",
      "Assigned team": fd.get("team") || "",
      "Missing asset notes": fd.get("missing_asset") || "",
      "Attachment notes": fd.get("attachment_notes") || "",
    };
    title = `Work Order · ${locationName || "Site TBD"}`;
  } else if (type === "parts_request") {
    lines = [...f.querySelectorAll('[data-row="part"]')].map((row) => ({
      part_number: row.querySelector("[name=part_number]")?.value || "",
      description: row.querySelector("[name=part_description]")?.value || "",
      quantity: row.querySelector("[name=quantity]")?.value || "",
      serial_number: row.querySelector("[name=serial_number]")?.value || "",
    }));
    const first = lines[0] || {};
    fields = {
      Location: locationName,
      Priority: fd.get("priority") || "MEDIUM",
      "Related work order": fd.get("work_order_ref") || "",
      "Part number": first.part_number || "",
      Description: first.description || "",
      Quantity: first.quantity || "",
      "Serial number": first.serial_number || "",
      "Required by": fd.get("required_by") || "",
      "Attachment notes": fd.get("attachment_notes") || "",
    };
    title = `Parts Request · ${locationName || "Site TBD"}`;
  } else if (type === "equipment_request") {
    fields = {
      Equipment: fd.get("equipment") || "",
      "Business reason": fd.get("business_reason") || "",
      "Needed by": fd.get("needed_by") || "",
      Location: locationName,
      Quantity: fd.get("quantity") || "",
      Priority: fd.get("priority") || "MEDIUM",
      "Attachment notes": fd.get("attachment_notes") || "",
    };
    title = `Equipment Request · ${fd.get("equipment") || "Item TBD"}`;
  } else {
    fields = {
      Location: locationName,
      Container: fd.get("container") || "",
      "Requested date": fd.get("requested_date") || "",
      Instructions: fd.get("instructions") || "",
      Priority: fd.get("priority") || "MEDIUM",
      "Attachment notes": fd.get("attachment_notes") || "",
    };
    title = `Roll Off Swap · ${locationName || "Site TBD"}`;
  }
  return {
    kind: "form",
    title,
    payload: {
      form_type: type,
      fields,
      location_id: fd.get("location_id") || "",
      asset_id: fd.get("asset_id") || "",
      lines,
    },
  };
}

async function persistRequest(f, recordState) {
  if (f.loadingAsset) await f.loadingAsset;
  const id = f.dataset.id;
  const body = { ...collectRequest(f), state: recordState, ...(id ? { revision: Number(f.dataset.revision) } : {}) };
  const r = id ? await put("/records/" + id, body) : await post("/records", body, { key: f.dataset.key });
  f.dataset.id = r.id;
  f.dataset.revision = r.revision;
  if (f.querySelector("#saved-photos"))
    f.querySelector("#saved-photos").innerHTML = photoLinks(r.payload.photos || [], r.id, r.revision);
  if (f.autosaver?.dirty) f.buffer();
  else forget(f.dataset.key);
  return upsert(r);
}

async function loadAssets(f) {
  const status = f.querySelector("#assetstatus");
  const selectEl = f.querySelector("#asset_id");
  if (!selectEl) return;
  const selected = selectEl.dataset.selected || selectEl.value;
  delete selectEl.dataset.selected;
  const generation = (f.assetGeneration || 0) + 1;
  f.assetGeneration = generation;
  const locId = f.querySelector("#location_id")?.value;
  selectEl.innerHTML = `<option value="">Entire site / unknown</option>`;
  if (!locId) {
    if (status) status.textContent = "Choose a mapped site to load MaintainX assets.";
    return;
  }
  if (status) status.textContent = "Loading assets…";
  try {
    const x = await get("/operations/assets/" + encodeURIComponent(locId));
    if (generation !== f.assetGeneration) return;
    for (const a of x.assets || []) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.path || a.name;
      if (a.id === selected) opt.selected = true;
      selectEl.append(opt);
    }
    if (status)
      status.textContent = (x.assets || []).length
        ? "Assets loaded from MaintainX snapshot."
        : "No assets mapped for this site.";
  } catch {
    if (status && generation === f.assetGeneration)
      status.textContent = "Assets unavailable. Continue with site-wide request.";
  }
}

async function uploadPhotos(f) {
  const input = f.querySelector("#request-photos");
  const files = Array.from(input?.files || []);
  if (!files.length) return;
  for (const file of files) {
    if (!file.size || file.size > 5000000) throw new Error("Choose photos under 5 MB each.");
    if (!["image/jpeg", "image/png"].includes(file.type)) throw new Error("Choose JPEG or PNG photos.");
  }
  // Flush prior writes before the upload revision changes. Freeze inputs while awaiting the server.
  await f.autosaver.flush();
  if (!f.dataset.id) await persistRequest(f, "draft");
  const controls = [...f.querySelectorAll("input,select,textarea,button")].filter((el) => !el.disabled);
  controls.forEach((el) => (el.disabled = true));
  try {
    for (const file of files) {
      const photo = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = () => reject(new Error("Could not read photo"));
        reader.readAsDataURL(file);
      });
      const r = upsert(
        await post(`/records/${f.dataset.id}/photos`, {
          revision: Number(f.dataset.revision),
          filename: file.name,
          photo,
        }),
      );
      f.dataset.revision = r.revision;
      f.querySelector("#saved-photos").innerHTML = photoLinks(r.payload.photos || [], r.id, r.revision);
    }
    input.value = "";
    forget(f.dataset.key);
  } finally {
    controls.forEach((el) => (el.disabled = false));
  }
}

function bindRequestForm(f) {
  if (f.dataset.bound) return;
  f.dataset.bound = "1";
  const status = f.querySelector(".autosave");
  f.autosaver = new Autosaver(async () => persistRequest(f, "draft"), status);
  f.buffer = () => {
    stash(f, "request", state.cat.forms[f.dataset.formType].title, snapshot(f), {
      type: f.dataset.formType,
      rows: f.querySelectorAll('[data-row="part"]').length,
    });
    f.autosaver.touch();
  };
  f.addEventListener("input", (e) => {
    if (e.target.type !== "file") f.buffer();
  });
  f.addEventListener("change", (e) => {
    if (e.target.type !== "file") f.buffer();
  });
  f.querySelector("#upload-photos")?.addEventListener("click", () =>
    mutate(async () => {
      await uploadPhotos(f);
      toast("Photos saved to server");
    }),
  );
  f.querySelector("#location_id")?.addEventListener("change", () => {
    f.loadingAsset = loadAssets(f);
    f.buffer();
  });
  f.addEventListener("click", (e) => {
    if (e.target.closest("[data-act=request-add-part]")) {
      e.preventDefault();
      f.querySelector("#partRows")?.insertAdjacentHTML("beforeend", partRows([{}]));
      f.buffer();
    }
    if (e.target.closest("[data-act=request-remove-line]")) {
      e.preventDefault();
      const row = e.target.closest("[data-row=part]");
      const host = f.querySelector("#partRows");
      if (row && host) {
        row.remove();
        if (!host.children.length) host.innerHTML = partRows([{}]);
        f.buffer();
      }
    }
  });
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const next = e.submitter?.value || "submitted";
    mutate(async () => {
      await f.autosaver.flush();
      await uploadPhotos(f);
      await persistRequest(f, next);
      toast(next === "draft" ? "Draft saved" : "Request submitted");
      if (next !== "draft") {
        state.page = "Forms";
        state.tab = "My submissions";
        state.requestWorkspace = null;
        await refresh();
        render();
      }
    });
  });
  f.loadingAsset = loadAssets(f);
}

export function openRequestWorkspace(formType, record = null, copy = null) {
  if (!isRequestWorkspace(formType)) return false;
  const meta = state.cat.forms[formType];
  const about = {
    work_order:
      "Submit maintenance, repair or inspection work. Mapped MaintainX assets appear after you choose a site.",
    parts_request: "Request parts and materials with quantities, serials and uploaded photos for the parts team.",
    equipment_request: "Request equipment with business justification, quantity and needed-by date.",
    roll_off_swap: "Request a roll-off container swap with site, container and instructions.",
  };
  const values = payloadFromRecord(record);
  const body =
    formType === "work_order"
      ? workOrderForm(values)
      : formType === "parts_request"
        ? partsForm(values)
        : formType === "equipment_request"
          ? equipmentForm(values)
          : rollOffForm(values);
  state.page = "Forms";
  state.requestWorkspace = formType;
  $("#content").innerHTML = workspaceShell(meta.title, about[formType], body);
  $("#crumb").textContent = "Forms · " + meta.title;
  document.querySelectorAll("nav button.nav").forEach((el) => {
    const on = el.dataset.id === "Forms";
    el.classList.toggle("active", on);
    if (on) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
  const f = $("#request-form");
  if (copy?.values) {
    const rows = f.querySelector("#partRows");
    if (rows && copy.meta.rows) rows.innerHTML = partRows(Array.from({ length: copy.meta.rows }, () => ({})));
    restore(f, copy);
  }
  bindRequestForm(f);
  if (copy?.values) f.buffer();
  return true;
}
