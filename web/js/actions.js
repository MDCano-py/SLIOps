// User actions, keyed by the data-act attribute of the clicked control.
import {
  $,
  esc,
  state,
  rec,
  get,
  post,
  api,
  refresh,
  upsert,
  people,
  name,
  locName,
  fmt,
  centralToday,
  addDays,
  newKey,
  fromCentralInput,
  locations,
} from "./core.js";
import {
  area,
  badge,
  button,
  card,
  empty,
  field,
  select,
  table,
  opt,
  modal,
  close,
  toast,
  mutate,
  showError,
} from "./components.js";
import { entryForm, rowFields, attachForms, formModal } from "./forms.js";
import {
  render,
  openRecord,
  vendorView,
  vendorValue,
  documentView,
  notices,
  inlineNotices,
  loadAudit,
} from "./views.js";

import { pendingCopies, forget, stash, snapshot, restore } from "./recovery.js";
import { restoreEntry } from "./forms.js";
import { allowedPage, allowedTabs, writeRoute } from "./routes.js";
import { label } from "./workspace.js";
import { workflowEditor } from "./workflows.js";
import { openSafetyEditor, addSafetyLine, removeSafetyLine } from "./safety.js";
import { openRequestWorkspace, isRequestWorkspace } from "./requests.js";

const ROLES = [
  "employee",
  "operator",
  "supervisor",
  "admin",
  "high_admin",
  "vendor_reviewer",
  "ap",
  "legal",
  "logistics",
];

/** Open a record even if it is not in the loaded workspace (e.g. from a notification). */
async function find(id) {
  return upsert(await get("/records/" + id));
}

async function download(path, body, filename, open = false) {
  const r = await api(path, body ? "POST" : "GET", body ?? undefined);
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = url;
  if (open) Object.assign(a, { target: "_blank", rel: "noopener" });
  else a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function reload(after) {
  await refresh();
  render();
  if (after) await after();
}

function addSigner() {
  const div = document.createElement("div");
  div.className = "card fieldgrid signerrow";
  div.innerHTML = `<div><label>Assigned user</label><select data-field="email" required><option value="">Choose signer</option>${opt(people())}</select>
    </div><details class="wide"><summary>Page and position</summary><div class="fieldgrid">${[
      ["page", 1],
      ["x", 72],
      ["y", 72],
      ["w", 230],
      ["h", 65],
    ]
      .map(
        ([k, v]) => `<div><label>${k}</label><input type="number" step="any" data-field="${k}" value="${v}" required>
      </div>`,
      )
      .join(
        "",
      )}</div></details>${button("Place on PDF preview", "place-signer")}${button("Remove field", "remove-signer")}`;
  $("#signerfields").append(div);
}

let previewSelection = null,
  pdfPreview = null;
function drawPreviewFields() {
  const stage = $("#pdf-preview-stage");
  if (!stage || !pdfPreview) return;
  stage.querySelectorAll(".signature-overlay").forEach((el) => el.remove());
  [...document.querySelectorAll(".signerrow")].forEach((row, i) => {
    const n = (k) => Number(row.querySelector(`[data-field="${k}"]`).value);
    if (n("page") !== pdfPreview.page) return;
    const el = document.createElement("span");
    el.className = "signature-overlay";
    const w = pdfPreview.width,
      h = pdfPreview.height;
    Object.assign(el.style, {
      left: `${(100 * n("x")) / w}%`,
      top: `${(100 * (h - n("y") - n("h"))) / h}%`,
      width: `${(100 * n("w")) / w}%`,
      height: `${(100 * n("h")) / h}%`,
    });
    el.textContent = `Field ${i + 1}`;
    stage.append(el);
  });
}
async function showPdfPreview() {
  const form = $("#doc-form");
  if (!form) return;
  const file = form.querySelector("[name=pdf]").files[0];
  const page = Number($("#pdf-preview-page").value);
  const raw = await file64(file);
  const result = await post("/documents/preview", { pdf: raw, page });
  if (!form.isConnected || form.querySelector("[name=pdf]").files[0] !== file) return;
  pdfPreview = result;
  $("#pdf-preview-page").max = result.page_count;
  const stage = $("#pdf-preview-stage");
  stage.innerHTML = `<img alt="PDF page ${result.page} of ${result.page_count}" src="data:image/png;base64,${result.png}">`;
  $("#pdf-preview-status").textContent =
    `Page ${result.page} of ${result.page_count}. Select a signature field, then click where its upper-left corner should go.`;
  drawPreviewFields();
}
function file64(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.size || file.size > 10_000_000) return reject(new Error("Select a PDF under 10 MB"));
    const r = new FileReader();
    r.onload = () => resolve(r.result.split(",")[1]);
    r.onerror = () => reject(new Error("Could not read the selected file"));
    r.readAsDataURL(file);
  });
}

function canvasDraw() {
  const c = $("#signature"),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = "#173d35";
  ctx.lineWidth = 2.5;
  let down = false;
  const pt = (e) => {
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height];
  };
  c.onpointerdown = (e) => {
    down = true;
    c.setPointerCapture(e.pointerId);
    ctx.beginPath();
    ctx.moveTo(...pt(e));
  };
  c.onpointermove = (e) => {
    if (down) {
      ctx.lineTo(...pt(e));
      ctx.stroke();
    }
  };
  c.onpointerup = c.onpointercancel = () => (down = false);
}

export const ACTIONS = {
  "safety-import"() {
    modal(
      "Import safety form definition",
      `<p class="hint">Paste a complete BOL, JSA Full, JSA Lite or Safe Work Permit definition. Incomplete recovered inventory cannot be published. A High Administrator can activate a complete definition without an external approval reference.</p>
      <div class="btnrow">${button("Import recovered WOS drafts", "safety-import-recovered")}</div>
      <form id="schema-form" class="form">${field("Source label", "source_label", "", "text", true)}
      <div class="wide"><label for="definition">Definition JSON</label><textarea id="definition" name="definition" required></textarea></div>
      <div class="btnrow"><button type="button" id="schema-check">Check contract</button><button class="primary">Save draft definition</button></div>
      <pre id="schema-gaps"></pre></form>`,
    );
    $("#schema-check").onclick = () =>
      mutate(async () => {
        const result = await post("/safety-forms/validate-schema", { definition: JSON.parse($("#definition").value) });
        $("#schema-gaps").textContent = result.ok ? "Contract satisfied." : result.gaps.join("\n");
      });
    $("#schema-form").onsubmit = (event) => {
      event.preventDefault();
      mutate(async () => {
        const fd = new FormData(event.target);
        await post(
          "/safety-forms/schemas",
          { source_label: fd.get("source_label"), definition: JSON.parse(fd.get("definition")) },
          { key: newKey() },
        );
        await close();
        await reload();
        toast("Definition saved as a draft");
      });
    };
  },
  async "safety-inspect"(id) {
    const page = await get("/safety-forms/schemas");
    const schema = page.items.find((s) => s.id === id);
    if (!schema) throw new Error("Reload the list of revisions.");
    const def = schema.definition;
    const fields = (fs) =>
      fs.map((f) => [
        esc(f.label),
        esc(f.type.replaceAll("_", " ")),
        f.required ? "Required" : "Optional",
        esc(f.options?.join(", ") || ""),
      ]);
    modal(
      schema.title + " · v" + schema.version,
      `<p>${esc(schema.source_label)} · ${esc(schema.status)}</p>` +
        def.sections
          .map((s) =>
            card(
              s.title,
              (s.when ? `<p>Applies when ${esc(s.when.field)} = ${esc(s.when.equals)}</p>` : "") +
                table(["Field", "Type", "Requirement", "Choices"], fields(s.fields || [])) +
                (s.repeat
                  ? `<h3>Repeatable lines</h3>` +
                    table(["Field", "Type", "Requirement", "Choices"], fields(s.repeat.columns))
                  : ""),
            ),
          )
          .join("") +
        card(
          "Required roles",
          table(
            ["Step", "Role", "Requirement"],
            [
              ...def.signatures.map((r) => ["Sign", esc(r.label), r.required ? "Required" : "Optional"]),
              ...def.approvals.map((r) => ["Approve", esc(r.label), r.required ? "Required" : "Optional"]),
            ],
          ),
        ) +
        button("Back to definitions", "safety-definitions"),
    );
  },
  async "safety-definitions"() {
    const page = await get("/safety-forms/schemas");
    modal(
      "Safety form definitions",
      page.items.length
        ? table(
            ["Form", "Version", "Status", "Approval", "", ""],
            page.items.map((schema) => [
              esc(schema.title),
              esc(schema.version),
              esc(schema.status),
              esc(schema.approval_reference || "—"),
              button("Inspect", "safety-inspect", schema.id),
              schema.status === "draft"
                ? button("Publish", "safety-publish", schema.id)
                : schema.status === "published"
                  ? button("Retire", "safety-retire", schema.id)
                  : "",
            ]),
          )
        : empty("No definitions imported."),
    );
  },
  "safety-import-recovered"() {
    mutate(async () => {
      const result = await post("/safety-forms/schemas/import-recovered", {}, { key: newKey() });
      await close();
      await reload();
      toast(`${result.items.length} recovered forms ready for review`);
      await ACTIONS["safety-definitions"]();
    });
  },
  "safety-activate-recovered"() {
    formModal(
      "Activate safety and transport forms",
      `<p class="wide">Activate the recovered, contract-validated form templates that do not already have a published version. Existing published versions remain unchanged. Required signatures and individual permit approvals remain in force.</p>`,
      (_fd, key) => post("/safety-forms/schemas/import-recovered", { activate: true }, { key }),
      "Available forms activated",
    );
  },
  "safety-publish"(id) {
    formModal(
      "Publish definition",
      field("Reference (optional)", "approval_reference", "", "text", false),
      (fd) => post("/safety-forms/schemas/" + id + "/publish", { approval_reference: fd.get("approval_reference") }),
      "Definition published",
    );
  },
  "safety-retire"(id) {
    formModal(
      "Retire definition",
      area("Reason", "reason", "", true),
      (fd) => post("/safety-forms/schemas/" + id + "/retire", { reason: fd.get("reason") }),
      "Definition retired",
    );
  },
  async "safety-reference"(key, copy) {
    const defs = await get("/safety-forms/reference");
    openSafetyEditor({ definition: defs[key], id: "reference-" + key }, null, {
      reference: true,
      copy: copy?.token ? copy : null,
    });
  },
  "discard-copy"(token) {
    if (window.confirm("Discard only the unsynced copy in this tab?")) {
      forget(token);
      render();
    }
  },
  async recover(token) {
    const d = pendingCopies().find((x) => x.token === token);
    if (!d) throw new Error("This copy is no longer available.");
    const current = d.id ? await find(d.id) : null;
    if (current && current.revision !== Number(d.revision)) {
      modal(
        "A newer revision exists",
        `<p>Review your unsynced text before continuing. The saved record has not been changed.</p>${table(
          ["Field", "Unsynced text"],
          Object.entries(d.values).map(([k, v]) => [esc(k), esc(v.join(" / "))]),
        )}${button("Open saved revision", "open", current.id)}`,
      );
      return;
    }
    if (d.kind === "vendor-setup") return ACTIONS["new-vendor"]("", d);
    if (d.kind === "document") return ACTIONS["new-document"]("", d);
    if (d.kind === "safety") {
      if (d.meta.reference) return ACTIONS["safety-reference"](d.meta.key, d);
      const schema = state.cat.safety_schemas.find((s) => s.id === d.meta.schema);
      if (!schema) throw new Error("This form revision is no longer active. Review your saved draft.");
      return openSafetyEditor(schema, current, { amend: d.meta.amend, copy: d });
    }
    if (d.kind === "request" && isRequestWorkspace(d.meta?.type || d.type)) {
      return openRequestWorkspace(d.meta?.type || d.type, current, d);
    }
    restoreEntry(d);
  },
  "safety-new"(id) {
    const schema = (state.cat.safety_schemas || []).find((item) => item.id === id);
    if (!schema) throw new Error("Published safety form was not found");
    openSafetyEditor(schema);
  },
  "safety-edit"(id) {
    openSafetyEditor({ id: rec(id).payload.schema_id, version: rec(id).payload.schema_version }, rec(id));
  },
  "safety-amend"(id) {
    openSafetyEditor({ id: rec(id).payload.schema_id, version: rec(id).payload.schema_version }, rec(id), {
      amend: true,
    });
  },
  "safety-add-line"(id) {
    addSafetyLine(id);
  },
  "safety-remove-line"(_id, event) {
    removeSafetyLine(event);
  },
  "safety-sign"(id) {
    const [rid, role] = id.split("|");
    const record = rec(rid);
    formModal(
      "Sign " + role,
      `<label><input class="checkbox" type="checkbox" name="consent" required> I consent to sign this assigned role.</label>`,
      (fd) =>
        post("/safety-forms/" + rid + "/sign", {
          revision: record.revision,
          role,
          consent: true,
          method: "electronic",
        }),
      "Signature recorded",
    );
  },
  "safety-decide"(id) {
    const [rid, role] = id.split("|");
    const record = rec(rid);
    formModal(
      "Decide " + role,
      select("Decision", "decision", ["approve", "return"]) + area("Comment", "comment"),
      (fd) =>
        post("/safety-forms/" + rid + "/decide", {
          revision: record.revision,
          role,
          decision: fd.get("decision"),
          comment: fd.get("comment"),
        }),
      "Decision recorded",
    );
  },
  "safety-use"(id) {
    const record = rec(id);
    mutate(async () => {
      await post("/safety-forms/" + id + "/use", { revision: record.revision });
      toast("Permit use recorded");
    });
  },
  "safety-archive"(id) {
    const record = rec(id);
    formModal(
      "Archive safety form",
      area("Reason", "reason", "", true),
      (fd) => post("/safety-forms/" + id + "/archive", { revision: record.revision, reason: fd.get("reason") }),
      "Archived",
    );
  },
  async "external-invite"(id) {
    const [rid, index] = id.split("|");
    const record = rec(rid);
    const result = await post("/documents/" + rid + "/external-invites", {
      field: Number(index),
      revision: record.revision,
    });
    modal(
      "Invitation queued",
      `<p>Invitation ${esc(result.invitation_id)} is ${esc(result.delivery_status)}. The one-time code is not shown here.</p>`,
    );
  },
  "registry-new"() {
    formModal(
      "Record verified source registry row (manual)",
      field("Legal company name", "name", "", "text", true) +
        select("Source", "source", ["Jordan inventory", "Business Central"]) +
        field("Source reference / vendor number", "source_ref", "", "text", true) +
        field("Source observed at (Central)", "source_recorded_at", "", "datetime-local", true) +
        area("Evidence reference (not credentials)", "evidence", "", true),
      (fd, key) =>
        post(
          "/vendors/registry",
          { ...Object.fromEntries(fd), source_recorded_at: fromCentralInput(fd.get("source_recorded_at")) },
          { key },
        ),
      "Source registry record saved",
    );
  },
  "registry-import"() {
    modal(
      "Import reviewed vendor registry extract",
      `<p class="hint">Paste a JSON array of reviewed rows (name, source, source_ref, source_recorded_at, evidence). Dry-run first; apply never activates vendors.</p>
      <form id="registry-import-form" class="form"><div class="wide"><label for="registry-rows">Rows JSON</label><textarea id="registry-rows" required></textarea></div>
      <div class="btnrow"><button type="submit">Preview import</button></div></form>`,
    );
    $("#registry-import-form").onsubmit = (event) => {
      event.preventDefault();
      mutate(async () => {
        const rows = JSON.parse($("#registry-rows").value);
        const preview = await post("/vendors/registry/import", { rows }, { key: newKey() });
        if (
          !confirm(
            `Preview: ${preview.new} new, ${preview.update} updates. Apply this fingerprint?\n${preview.fingerprint}`,
          )
        )
          return;
        await post(
          "/vendors/registry/import",
          { rows, apply: true, fingerprint: preview.fingerprint },
          { key: newKey() },
        );
        await close();
        await reload();
        toast("Registry import applied (vendors remain inactive)");
      });
    };
  },
  async "registry-list"() {
    const page = await get("/vendors/registry?limit=100");
    modal(
      "Vendor registry — recorded sources",
      `<p class="sub">Manually recorded source evidence; not live ERP data or vendor activation.</p>` +
        (page.items.length
          ? table(
              ["Company", "Source", "Reference", "Observed", ""],
              page.items.map((r) => [
                esc(r.title),
                esc(r.payload.source),
                esc(r.payload.source_ref),
                esc(fmt(r.payload.source_recorded_at)),
                button("Open", "open", r.id),
              ]),
            )
          : empty("No reviewed source records")) +
        (page.next_cursor ? "<p>Additional records are available through Records & Archive search.</p>" : ""),
    );
  },
  async "erp-evidence"(id) {
    const r = rec(id);
    const page = await get("/vendors/registry?limit=100");
    const entries = page.items.filter(
      (x) => x.payload.source === "Business Central" && x.title.toLowerCase() === r.title.toLowerCase(),
    );
    if (!entries.length) throw new Error("Record the matching Business Central source row first.");
    formModal(
      "Record manual Business Central evidence",
      select(
        "Matching registry row",
        "registry_id",
        entries.map((x) => ({ value: x.id, label: x.title + " · " + x.payload.source_ref })),
      ) +
        select("Observed status", "status", ["present", "not_eligible", "requires_review"]) +
        area("Evidence reference", "evidence", "", true),
      (fd, key) => post(`/vendor/${id}/erp-evidence`, { ...Object.fromEntries(fd), revision: r.revision }, { key }),
      "Evidence saved; vendor not automatically activated",
    );
  },
  "legacy-archive-import"() {
    modal(
      "Import reviewed legacy archive",
      `<p>Import 1–100 reviewed, hashed source rows. This preserves evidence only; it does not activate legacy records or acknowledgements.</p><form id="legacy-form" class="form"><label>Reviewed JSON batch<input type="file" id="legacy-file" accept=".json" required></label>${field("Approved change reference", "approval_reference", "", "text", true)}<button class="primary">Preview</button></form><div id="legacy-preview"></div>`,
    );
    $("#legacy-form").onsubmit = (e) => {
      e.preventDefault();
      mutate(async () => {
        const f = $("#legacy-file").files[0];
        if (!f || f.size > 5000000) throw new Error("Choose reviewed JSON under 5 MB");
        const rows = JSON.parse(await f.text());
        const approval_reference = new FormData(e.target).get("approval_reference");
        const p = await post("/admin/legacy-archive", { rows });
        $("#legacy-preview").innerHTML =
          `<p>${esc(p.new)} new · ${esc(p.already_archived)} already archived</p><button type="button" class="primary" id="legacy-confirm">Import reviewed batch</button>`;
        $("#legacy-confirm").onclick = () =>
          mutate(async () => {
            await post("/admin/legacy-archive", { rows, approval_reference, apply: true, fingerprint: p.fingerprint });
            await close();
            await reload();
            toast("Legacy archive preserved");
          });
      });
    };
  },
  "duty-new"() {
    formModal(
      "Schedule non-Control Room duty",
      select("Employee", "email", people()) +
        select("Duty", "category", [
          "Driver",
          "Supervisor",
          "Relief",
          "Observer",
          "Training",
          "Coverage",
          "Field operator",
          "Office",
          "Other",
        ]) +
        field("Start (Central)", "start", "", "datetime-local", true) +
        field("End (Central)", "end", "", "datetime-local", true) +
        select("Location (optional)", "location", locations(), "", { optional: true }) +
        area("Notes", "notes", ""),
      (fd, key) =>
        post(
          "/schedule/duties",
          { ...Object.fromEntries(fd), start: fromCentralInput(fd.get("start")), end: fromCentralInput(fd.get("end")) },
          { key },
        ),
      "Duty published",
    );
  },
  "duty-cancel"(id) {
    const r = rec(id);
    formModal(
      "Cancel scheduled duty",
      area("Reason", "reason", "", true),
      (fd) => post(`/schedule/duties/${id}/cancel`, { revision: r.revision, reason: fd.get("reason") }),
      "Duty cancelled",
    );
  },
  async "supervisor-report"() {
    const x = await get("/operations/supervisor-report?days=7");
    const notice = x.notices.map((r) => [
      esc(r.title),
      esc(r.revision),
      esc(name(r.email)),
      esc(r.acknowledged ? fmt(r.acknowledged) : "Pending"),
    ]);
    const handovers = x.handovers.map((r) => [
      esc(r.title),
      esc(r.shift_type || "—"),
      esc(r.revision),
      esc(name(r.owner)),
      esc(r.receipts.map((a) => name(a.email) + " · " + fmt(a.at)).join("; ") || "None recorded"),
      esc(r.pending_current_receivers.map(name).join(", ") || "None currently due"),
      button("Open", "open", r.id),
    ]);
    modal(
      "Supervisor operational report",
      `<p>As of ${esc(fmt(x.as_of))}. Last seven days of submitted handovers; pending refers to currently receiving assignments. Day ${esc(x.handover_by_shift_type?.Day || 0)} · Night ${esc(x.handover_by_shift_type?.Night || 0)}.</p>` +
        (x.truncated
          ? '<p class="sub">Bounded results: some records omitted. Do not interpret these counts as totals.</p>'
          : "") +
        card(
          "Mandatory operator notices",
          notice.length
            ? table(["Notice", "Revision", "Operator", "Acknowledged"], notice)
            : empty("No published notices"),
        ) +
        card(
          "Pending SOP acknowledgements",
          (x.pending_sop_acknowledgements || []).length
            ? table(
                ["SOP", "Revision", "Operator"],
                x.pending_sop_acknowledgements.map((r) => [esc(r.title), esc(r.revision), esc(name(r.email))]),
              )
            : empty("No pending SOP acknowledgements in scanned records"),
        ) +
        card(
          "Handover acknowledgements",
          handovers.length
            ? table(["Handover", "Shift", "Revision", "Author", "Receipts", "Currently pending", ""], handovers)
            : empty("No submitted handovers in window"),
        ) +
        card(
          "Operational exceptions",
          (x.operational_exceptions || []).length
            ? table(
                ["Observation", "Priority", "Category", ""],
                x.operational_exceptions.map((r) => [
                  esc(r.title),
                  esc(r.priority || ""),
                  esc(r.category || ""),
                  button("Open", "open", r.id),
                ]),
              )
            : empty("No high-priority exceptions in window"),
        ) +
        card(
          "Overdue tasks",
          x.overdue_tasks.length
            ? table(
                ["Task", "Due", ""],
                x.overdue_tasks.map((r) => [esc(r.title), esc(fmt(r.due)), button("Open", "open", r.id)]),
              )
            : empty("No overdue tasks in scanned records"),
        ),
    );
  },
  "delegation-new"() {
    formModal(
      "Temporary workflow delegation",
      select("Delegate", "delegate", people()) +
        field("Start", "start", "", "datetime-local", true) +
        field("End", "end", "", "datetime-local", true) +
        area("Reason", "reason", "", true),
      (fd, key) =>
        post(
          "/workflows/delegations",
          {
            delegate: fd.get("delegate"),
            start: fromCentralInput(fd.get("start")),
            end: fromCentralInput(fd.get("end")),
            reason: fd.get("reason"),
            scopes: ["workflow"],
          },
          { key },
        ),
      "Delegation activated",
    );
  },
  "delegation-revoke"(id) {
    const r = rec(id);
    formModal(
      "Revoke temporary delegation",
      area("Reason", "reason", "", true),
      (fd) => post(`/workflows/delegations/${id}/revoke`, { revision: r.revision, reason: fd.get("reason") }),
      "Delegation revoked",
    );
  },
  "workflow-recover"(id) {
    const r = rec(id);
    formModal(
      "Recover workflow assignment (High Admin)",
      select(
        "Outstanding assignee",
        "from_email",
        r.payload.current_assignees.map((e) => ({ value: e, label: name(e) })),
      ) +
        select("Replacement (must be eligible)", "to_email", people()) +
        area("Reason", "reason", "", true),
      (fd, key) =>
        post(`/workflows/${id}/recover-assignment`, { ...Object.fromEntries(fd), revision: r.revision }, { key }),
      "Assignment transferred; no decision made",
    );
  },
  "workflow-escalate"(id) {
    const r = rec(id);
    formModal(
      "Escalate workflow to High Administrators",
      area("Reason", "reason", "", true),
      (fd, key) => post(`/workflows/${id}/escalate`, { revision: r.revision, reason: fd.get("reason") }, { key }),
      "Escalation recorded",
    );
  },
  "workspace-search"() {
    modal(
      "Search SLIOps",
      `<form id="discovery-search" class="fieldgrid">
      ${field("Search records and operational observations", "query", "", "text", true)}
      <div class="btnrow"><button class="primary">Search</button></div></form>
      <p class="sub">Searches authorized titles, IDs, types and Shift Log text; not private form fields or PDF contents.</p>
      <div id="discovery-results" aria-live="polite"></div>`,
    );
    const form = $("#discovery-search"),
      results = $("#discovery-results");
    let generation = 0;
    async function load(query, cursor, append, request) {
      try {
        const page = await get(
          `/discovery/search?query=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`,
        );
        if (!results.isConnected || generation !== request) return;
        if (!append) results.innerHTML = "";
        results.querySelector(".search-more")?.remove();
        results.insertAdjacentHTML(
          "beforeend",
          page.items.length
            ? table(
                ["Record", "Status", "Updated", ""],
                page.items.map((r) => [
                  esc(r.title) + " · " + esc(r.kind),
                  esc(r.state),
                  esc(fmt(r.updated)),
                  button("Open", "open", r.id),
                ]),
              )
            : empty("No matching records in this page."),
        );
        if (page.next_cursor) {
          const more = document.createElement("button");
          more.type = "button";
          more.className = "search-more";
          more.textContent = "Search more records";
          more.onclick = () => {
            more.disabled = true;
            load(query, page.next_cursor, true, request);
          };
          results.append(more);
        }
      } catch (err) {
        if (results.isConnected && generation === request) results.textContent = err.message;
      }
    }
    form.onsubmit = (e) => {
      e.preventDefault();
      const query = new FormData(form).get("query");
      results.textContent = "Searching…";
      load(query, "", false, ++generation);
    };
  },
  "site-history"() {
    modal(
      "Site and asset history",
      `<form id="site-query" class="fieldgrid">
      ${select("Site", "site", locations(), $("#content form.entry #location")?.value || "")}
      <div class="btnrow"><button class="primary">View history</button></div></form>
      ${locations().length > 8 ? '<label for="filter-site">Find a site</label><input id="filter-site" type="search" placeholder="Type part of a site name">' : ""}
      <div id="site-quick" class="site-quick">${
        locations().length
          ? locations()
              .map((l) => button(l.label, "site-pick", l.value))
              .join("")
          : "<p>No active sites. Ask your administrator to map a location.</p>"
      }</div>
      <div id="site-results" aria-live="polite"></div>`,
    );
    const form = $("#site-query"),
      results = $("#site-results");
    $("#filter-site")?.addEventListener("input", (event) => {
      const q = event.target.value.trim().toLowerCase();
      for (const b of document.querySelectorAll("#site-quick button"))
        b.hidden = !b.textContent.toLowerCase().includes(q);
    });
    let generation = 0;
    async function load(site, asset, cursor, append, request) {
      try {
        const p = await get(
          `/discovery/sites/${encodeURIComponent(site)}?asset=${encodeURIComponent(asset)}&cursor=${encodeURIComponent(cursor)}`,
        );
        if (!results.isConnected || generation !== request) return;
        if (!append) {
          results.innerHTML =
            `<h2>${esc(p.site.name)}</h2><p class="sub">${p.snapshot ? "MaintainX snapshot: " + esc(fmt(p.snapshot)) : "MaintainX snapshot unavailable"}. Not live equipment status.</p>` +
            select(
              "Filter asset",
              "site-asset",
              p.assets.map((a) => ({ value: a.id, label: a.path || a.name })),
              asset,
              { optional: true },
            );
          results.insertAdjacentHTML("beforeend", `<p class="sub">${p.assets.length} mapped assets</p>`);
          $("#site-asset", results).onchange = (e) => load(site, e.target.value, "", false, ++generation);
        }
        results.querySelector(".site-more")?.remove();
        results.insertAdjacentHTML(
          "beforeend",
          p.items.length
            ? table(
                ["Observation", "Occurred", "Asset", ""],
                p.items.map((r) => [
                  esc(r.title),
                  esc(fmt(r.occurred_at)),
                  esc(r.asset_name || "Site-wide"),
                  button("Open", "open", r.id),
                ]),
              )
            : empty("No authorized Shift Log entries in this page."),
        );
        if (p.next_cursor) {
          const more = document.createElement("button");
          more.className = "site-more";
          more.type = "button";
          more.textContent = "Load more history";
          more.onclick = () => {
            more.disabled = true;
            load(site, asset, p.next_cursor, true, request);
          };
          results.append(more);
        }
      } catch (err) {
        if (results.isConnected && generation === request) results.textContent = err.message;
      }
    }
    form.onsubmit = (e) => {
      e.preventDefault();
      load(new FormData(form).get("site"), "", "", false, ++generation);
    };
    $("#site").onchange = () => {
      if ($("#site").value) form.requestSubmit();
      else {
        generation++;
        results.innerHTML = "";
      }
    };
    if ($("#site").value) form.requestSubmit();
  },
  "site-pick"(id) {
    $("#site").value = id;
    $("#site-query").requestSubmit();
  },
  async "integration-health"() {
    const x = await get("/discovery/health");
    modal(
      "Integration health",
      `<p class="sub">As of ${esc(fmt(x.as_of))}. Configuration and snapshot status, not live connection tests.</p>` +
        table(
          ["Source", "Status"],
          [
            [
              "MaintainX",
              esc(x.maintainx.status + (x.maintainx.captured_at ? " · " + fmt(x.maintainx.captured_at) : "")),
            ],
            ...["logistics", "ignition", "hivemq", "samsara", "snowflake", "business_central"].map((k) => [
              esc(k),
              esc(x[k]),
            ]),
          ],
        ) +
        card(
          "Notification outbox",
          x.outbox.length
            ? table(
                ["Status", "Count"],
                x.outbox.map((r) => [esc(r.status), esc(r.count)]),
              )
            : empty("No external deliveries recorded."),
        ),
    );
  },
  "send-feedback"() {
    formModal(
      "Send feedback to developers",
      select("Category", "category", ["Issue", "Suggestion", "Question"]) +
        field("Subject", "title", "", "text", true) +
        area("Details (do not include passwords or secrets)", "detail", "", true),
      (fd, key) => post("/discovery/feedback", Object.fromEntries(fd), { key }),
      "Feedback recorded",
    );
  },
  "record-decision"(id) {
    const r = rec(id);
    formModal(
      "Record operational decision",
      `<p class="wide sub">Linked to ${esc(r.title)}, revision ${r.revision}. Visible to authorized readers of that source.</p>` +
        field("Title", "title", "", "text", true) +
        area("Observation", "observation", "", true) +
        area("Decision", "decision", "", true) +
        area("Reason", "reason", "", true) +
        area("Expected outcome", "expected_outcome", "", true),
      (fd, key) =>
        post("/discovery/decisions", { ...Object.fromEntries(fd), source_id: id, revision: r.revision }, { key }),
      "Decision recorded",
    );
  },
  "record-outcome"(id) {
    const r = rec(id);
    formModal(
      "Record measured or observed outcome",
      area("Observed outcome", "observed", "", true) + area("Evidence or measurement reference", "evidence", "", true),
      (fd) =>
        post(`/discovery/decisions/${encodeURIComponent(id)}/outcome`, {
          ...Object.fromEntries(fd),
          revision: r.revision,
        }),
      "Outcome recorded",
    );
  },
  async go(id) {
    if (!allowedPage(id, state.me.roles)) throw new Error("This page is not available for your role.");
    await close();
    if ($("#modal").open) return;
    // Do not leave a full-page editor with unsaved work on the server.
    const editor = $("#safety-editor") || $("#request-form");
    if (editor?.autosaver) await editor.autosaver.flush();
    if (editor?.querySelector("#request-photos")?.files?.length) {
      throw new Error("Upload selected photographs or clear the file selection before leaving.");
    }
    state.requestWorkspace = null;
    state.safetyWorkspace = null;
    state.page = id;
    state.tab = allowedTabs(id, state.me.roles)[0];
    state.filters = {};
    $("#alert").innerHTML = "";
    await reload();
    if (!state.routeRestoring) writeRoute(state);
    post("/activity", { action: "page_view", target: id }).catch(() => {});
  },
  tab(id) {
    if (!allowedTabs(state.page, state.me.roles).includes(id)) return;
    state.tab = id;
    render();
    if (!state.routeRestoring) writeRoute(state);
  },
  async close() {
    if (state.page === "Control Room" && state.notices.length && $("#mandatory-gate")) return;
    await close();
    if (state.page === "Control Room" && state.notices.length && !$("#modal").open) render();
  },
  notices: () => notices(),
  async open(id) {
    openRecord(await find(id));
  },
  edit(id) {
    const r = rec(id);
    if (r.kind === "form" && isRequestWorkspace(r.payload.form_type)) {
      openRequestWorkspace(r.payload.form_type, r);
      return;
    }
    modal((r.state === "draft" ? "Continue " : "Edit ") + r.title, entryForm(r.kind, r));
    attachForms();
  },
  "new-act"(id) {
    if (!["Short-term ACT", "Long-term ACT"].includes(id)) return;
    modal("New " + id, entryForm("note", { payload: { type: id } }));
    attachForms();
  },
  "new-record"(id) {
    if (id === "shift") return ACTIONS["day-shift"](state.day || centralToday());
    modal(id === "calendar" ? "Add work event" : "New " + id.replaceAll("_", " "), entryForm(id));
    attachForms();
  },
  form(id) {
    if (isRequestWorkspace(id)) {
      openRequestWorkspace(id);
      return;
    }
    modal(state.cat.forms[id].title, entryForm("form", { payload: { form_type: id } }));
    attachForms();
  },
  "add-wo"() {
    $("#woRows").insertAdjacentHTML("beforeend", rowFields("wo"));
  },
  "add-unit"() {
    $("#unitRows").insertAdjacentHTML("beforeend", rowFields("unit"));
  },
  "remove-row"(id, e) {
    e.target.closest(".structured").remove();
  },

  "day-focus"(day) {
    state.day = day;
    state.view = "Day";
    render();
  },
  "day-shift"(day) {
    const start = fromCentralInput(day + "T06:00"),
      end = fromCentralInput(day + "T18:00");
    modal("Create shift", entryForm("shift", { title: "Day shift · " + day, payload: { start, end } }));
    const form = $("#modal form.entry"),
      { title, start: from, end: to, shift_type: type } = form.elements;
    let customTime = false,
      customTitle = false;
    title.oninput = () => {
      customTitle = true;
    };
    from.oninput = to.oninput = () => {
      customTime = true;
    };
    type.onchange = () => {
      if (!customTitle) title.value = type.value + " shift · " + day;
      if (customTime) return;
      const night = type.value === "Night";
      from.value = day + (night ? "T18:00" : "T06:00");
      to.value = night ? addDays(day, 1) + "T06:00" : day + "T18:00";
    };
    attachForms();
  },
  async dataset(kind) {
    await ACTIONS.go("Records & Archive");
    $("#archivekind").value = kind;
    $("#archivekind").dispatchEvent(new Event("change"));
  },
  "calendar-view"(id) {
    state.view = id;
    render();
  },
  "calendar-today"() {
    state.day = centralToday();
    render();
  },
  "calendar-prev"() {
    ACTIONS.calendarMove(-1);
  },
  "calendar-next"() {
    ACTIONS.calendarMove(1);
  },
  calendarMove(n) {
    const day = state.day || centralToday();
    if (state.view === "Month") {
      const [y, m] = day.split("-").map(Number);
      const t = new Date(Date.UTC(y, m - 1 + n, 1));
      state.day = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-01`;
    } else state.day = addDays(day, n * (state.view === "Week" ? 7 : 1));
    render();
  },

  async history(id) {
    const h = await get("/records/" + id + "/history");
    modal(
      "Record history",
      table(
        ["Revision", "State", "Actor", "Time (CT)", "Actions"],
        h.map((x) => [
          esc(x.revision),
          badge(x.snapshot.state, x.snapshot.state),
          esc(name(x.actor)),
          esc(fmt(x.at)),
          x.snapshot.kind === "document"
            ? button("Open PDF", "pdf-open", id + "|" + x.revision)
            : x.snapshot.redacted
              ? badge("Partial view")
              : x.snapshot.kind === "coverage" ? "" : button("JSON", "export-json", id + "|" + x.revision) +
                button("PDF", "export-pdf", id + "|" + x.revision),
        ]),
      ),
    );
  },
  "export-pdf": (id) => ACTIONS.exportAs(id, "pdf"),
  "export-json": (id) => ACTIONS.exportAs(id, "json"),
  exportAs(id, format) {
    const [rid, rev] = id.split("|");
    return download(
      "/records/" + rid + "/export",
      { format, revision: rev ? Number(rev) : rec(rid).revision },
      `SLIOps-${rid}-r${rev || rec(rid).revision}.${format}`,
    );
  },
  "pdf-open"(id) {
    const [rid, rev] = id.split("|");
    return download(`/documents/${rid}/pdf${rev ? "?revision=" + rev : ""}`, null, "document.pdf", true);
  },
  async ack(id) {
    const [rid, revision] = id.split("|");
    await post("/notices/" + rid + "/ack", { revision: Number(revision) });
    // Acknowledging a notice must not replace a full-page request/safety editor.
    if ($("#request-form") || $("#safety-editor")) {
      await refresh();
    } else {
      await reload();
    }
    if (state.notices.length) notices();
    else await close();
    toast("Acknowledgement recorded");
  },
  async read(id) {
    await post("/notifications/" + id + "/read", {});
    await reload();
  },

  "coverage-start"() {
    const now = new Date().toISOString();
    const shifts = state.records.filter((s) => s.kind === "shift" && s.state === "published" && s.payload.start > now && s.payload.assignments.some((a) => a.email === state.me.email) && !state.records.some((r) => r.kind === "coverage" && r.state === "published" && r.owner === state.me.email && r.payload.shift_id === s.id));
    if (!shifts.length) {
      modal("Request coverage", `<p>No eligible future published shift is assigned to you, or coverage is already open.</p>${button("View schedule", "go", "Schedule")}`);
      return;
    }
    formModal("Request coverage", select("Your published shift", "shift_id", shifts.map((s) => ({ value: s.id, label: `${s.title} · ${fmt(s.payload.start)}` }))) + area("Reason", "reason", "", true), (fd, key) => {
      const s = shifts.find((x) => x.id === fd.get("shift_id"));
      if (!s) throw new Error("Select a published shift.");
      return post("/coverage", { shift_id: s.id, revision: s.revision, reason: fd.get("reason") }, { key });
    }, "Coverage requested");
  },
  coverage(id) {
    const r = rec(id);
    formModal(
      "Request coverage",
      area("Reason", "reason", "", true),
      (fd, key) => post("/coverage", { shift_id: id, revision: r.revision, reason: fd.get("reason") }, { key }),
      "Coverage requested",
    );
  },
  "coverage-pickup"(id) {
    const r = rec(id);
    formModal("Pick up shift", `<p class="wide">Apply to cover this shift. Your schedule changes only after a supervisor awards coverage and validates eligibility.</p>`,
      () => post("/coverage/" + id + "/apply", { revision: r.revision }), "Application recorded");
  },
  "coverage-cancel"(id) {
    const r = rec(id);
    formModal("Cancel coverage request", `<p class="wide">Your original shift remains assigned to you. Any applicants will be notified.</p>` + area("Cancellation reason (optional)", "reason"),
      (fd) => post("/coverage/" + id + "/cancel", { revision: r.revision, reason: fd.get("reason") || "" }), "Coverage request cancelled");
  },
  "coverage-withdraw"(id) {
    const r = rec(id);
    formModal("Withdraw application", `<p class="wide">Withdraw your offer to cover this shift. The original assignment remains unchanged.</p>`,
      () => post("/coverage/" + id + "/withdraw", { revision: r.revision }), "Application withdrawn");
  },
  async apply(id) {
    await post("/coverage/" + id + "/apply", { revision: rec(id).revision });
    await reload();
    toast("Application recorded");
  },
  award(id) {
    const r = rec(id);
    formModal(
      "Award coverage",
      select(
        "Applicant",
        "email",
        r.payload.applications.map((x) => ({ value: x, label: name(x) })),
      ),
      (fd) => post("/coverage/" + id + "/award", { revision: r.revision, email: fd.get("email") }),
      "Coverage awarded",
    );
  },

  "new-vendor"(_id, copy) {
    const token = copy?.token || newKey();
    const email = state.me.email;
    modal(
      "New vendor case",
      `<form id="generic" class="fieldgrid">${field("Company name", "title", "", "text", true)}
      <p class="wide hint">Complete the entire form yourself or assign individual sections. The intake opens after creating your draft.</p>
      ${select("Sections 1 & 5 contributor", "owner1", people(), email)}
      ${[2, 3, 4].map((i) => select("Section " + i + " contributor", "owner" + i, people(), email)).join("")}
      ${select(
        "Authorized reviewer",
        "reviewer",
        people("vendor_reviewer").filter((u) => u.value !== email),
      )}
      ${select(
        "Accounts Payable",
        "ap",
        people("ap").filter((u) => u.value !== email),
      )}
      <p class="wide hint">Reviewer and AP must be independent of all contributors and the requester.</p>
      <span class="wide autosave" aria-live="polite"></span>
      <div class="wide"><button class="primary">Create draft &amp; open form</button></div></form>`,
    );
    const form = $("#generic");
    form.dataset.key = token;
    if (copy?.token) restore(form, copy);
    const buffer = () =>
      stash(form, "vendor-setup", "Vendor case · " + (form.elements.title.value || "New request"), snapshot(form));
    form.addEventListener("input", buffer);
    form.addEventListener("change", buffer);
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      return mutate(async () => {
        const r = upsert(
          await post(
            "/vendor",
            {
              title: fd.get("title"),
              owners: [1, 2, 3, 4].map((i) => fd.get("owner" + i)),
              reviewer: fd.get("reviewer"),
              ap: fd.get("ap"),
            },
            { key: token },
          ),
        );
        forget(token);
        vendorView(r);
        toast("Vendor draft created — complete the assigned sections");
      });
    };
  },
  vendor: (id) => vendorView(rec(id)),
  async "vendor-save-all"() {
    await mutate(async () => {
      for (const section of document.querySelectorAll("#modal [data-section]")) {
        await section.autosaver?.flush();
      }
      toast("Vendor drafts saved to server");
    });
  },
  async "vendor-submit-all"(rid) {
    await mutate(async () => {
      const versions = {};
      for (const section of document.querySelectorAll("#modal [data-section]")) {
        await section.autosaver?.flush();
        versions[section.dataset.section] = section.vendorVersion();
      }
      upsert(await post(`/vendor/${rid}/submit-owned`, { versions }));
      await reload(() => vendorView(rec(rid)));
      toast("Your sections submitted");
    });
  },
  async "vendor-submit"(id) {
    const [rid, i] = id.split("|");
    await mutate(async () => {
      // Reopening the dialog after a submission must not discard edits in other sections.
      for (const section of document.querySelectorAll("#modal [data-section]")) {
        await section.autosaver?.flush();
      }
      const current = rec(rid);
      upsert(
        await post("/vendor/" + rid + "/section", {
          index: Number(i),
          section_version: $("#vendor-" + i).vendorVersion(),
          value: vendorValue(current, Number(i)),
          submit: true,
        }),
      );
      await reload(() => vendorView(rec(rid)));
      toast("Section submitted");
    });
  },
  async "vendor-approve"(id) {
    await post("/vendor/" + id + "/transition", { revision: rec(id).revision, action: "approve" });
    await reload(() => vendorView(rec(id)));
    toast("Approval recorded");
  },
  "vendor-return"(id) {
    const r = rec(id);
    formModal(
      "Return section",
      select(
        "Section",
        "index",
        r.payload.sections.map((s, i) => ({ value: String(i), label: s.label })),
      ) + area("Reason", "reason", "", true),
      (fd) =>
        post("/vendor/" + id + "/transition", {
          revision: r.revision,
          action: "return",
          index: Number(fd.get("index")),
          reason: fd.get("reason"),
        }),
      "Section returned",
    );
  },

  document: (id) => documentView(rec(id)),
  "new-document"(_id, copy) {
    const key = newKey();
    modal(
      "Prepare document",
      `<p class="byline">Prepared by <b>${esc(state.me.name)}</b></p><form id="doc-form" class="form"><p class="autosave" aria-live="polite"></p>${field("Title", "title", "", "text", true)}<label>PDF file (10 MB maximum)</label>
        <input name="pdf" type="file" accept="application/pdf" required><p>Select a signer, then click the page to position their signature. After refresh, reselect the original file.</p>
        <div class="row"><label for="pdf-preview-page">Page</label><input type="number" id="pdf-preview-page" value="1" min="1" max="150">${button("Load page preview", "pdf-preview")}</div>
          <p id="pdf-preview-status" class="hint" aria-live="polite"></p><div id="pdf-preview-stage" class="pdf-preview-stage">
          </div>
        <div id="signerfields"></div>${button("Add signature field", "add-signer")}
        <details ${state.cat.policy.external_signing ? "" : "hidden"}><summary>External signer</summary><p class="hint">Optional. The one-time code is queued for the approved channel and is not shown here. Leave blank for internal signers only.</p>
        ${field("External email", "external_email")}${field("External name", "external_name")}${field("Page", "external_page", "1", "number")}${field("X", "external_x", "72", "number")}${field("Y", "external_y", "200", "number")}${field("W", "external_w", "220", "number")}${field("H", "external_h", "65", "number")}</details>
        <button class="primary">Publish to signers</button>
        </form>`,
    );
    previewSelection = null;
    pdfPreview = null;
    addSigner();
    const form = $("#doc-form");
    form.dataset.key = key;
    let originalHash = "";
    const buffer = () =>
      stash(form, "document", form.elements.title.value || "Prepare document", snapshot(form), {
        rows: form.querySelectorAll(".signerrow").length,
        hash: originalHash,
      });
    if (copy?.token) {
      $("#signerfields").replaceChildren();
      for (let i = 0; i < copy.meta.rows; i++) addSigner();
      restore(form, copy);
      originalHash = copy.meta.hash;
      form.querySelector(".autosave").textContent = "Restored placement. Select the original PDF again.";
    }
    form.addEventListener("input", buffer);
    form.addEventListener("click", (e) => {
      if (e.target.closest("[data-act=add-signer],[data-act=remove-signer],#pdf-preview-stage")) queueMicrotask(buffer);
    });
    form.querySelector("[name=pdf]").addEventListener("change", () => {
      pdfPreview = null;
      previewSelection = form.querySelector(".signerrow");
      $("#pdf-preview-stage").innerHTML = "";
      $("#pdf-preview-page").value = 1;
      $("#pdf-preview-status").textContent = "Preparing preview…";
      const file = form.elements.pdf.files[0];
      if (!file) {
        $("#pdf-preview-status").textContent = "Choose a file to preview.";
        return;
      }
      $("#modalerror").replaceChildren();
      if (!form.elements.title.value) form.elements.title.value = file.name.replace(/\.pdf$/i, "");
      mutate(async () => {
        if (file.size > 10_000_000) throw new Error("Choose a PDF under 10 MB.");
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))).join(
          ".",
        );
        if (copy?.meta?.hash && hash !== copy.meta.hash) {
          form.elements.pdf.value = "";
          throw new Error("This is a different PDF. Reselect the original or start a new document.");
        }
        originalHash = hash;
        buffer();
        await showPdfPreview();
      }).then((ok) => {
        if (!ok && form.isConnected)
          $("#pdf-preview-status").textContent = "Preview unavailable. Check the message above.";
      });
    });
    form.addEventListener("input", (e) => {
      const row = e.target.closest(".signerrow");
      if (row) {
        previewSelection = row;
        drawPreviewFields();
      }
    });
    $("#pdf-preview-stage").onclick = (e) => {
      if (!pdfPreview || !previewSelection?.isConnected) return;
      const img = $("#pdf-preview-stage img");
      if (!img) return;
      const box = img.getBoundingClientRect(),
        w = pdfPreview.width,
        h = pdfPreview.height;
      const input = (k) => previewSelection.querySelector(`[data-field="${k}"]`);
      const fw = Number(input("w").value),
        fh = Number(input("h").value);
      if (!Number.isFinite(fw) || !Number.isFinite(fh) || fw < 150 || fh < 55 || fw > w || fh > h) {
        $("#pdf-preview-status").textContent = "Set a valid signature field size first.";
        return;
      }
      input("page").value = pdfPreview.page;
      input("x").value =
        Math.round(Math.max(0, Math.min(w - fw, ((e.clientX - box.left) / box.width) * w)) * 100) / 100;
      input("y").value =
        Math.round(Math.max(0, Math.min(h - fh, h - ((e.clientY - box.top) / box.height) * h - fh)) * 100) / 100;
      previewSelection = null;
      $("#pdf-preview-status").textContent = "Field positioned. Select another field or load a different page.";
      drawPreviewFields();
    };
    $("#doc-form").onsubmit = (e) => {
      e.preventDefault();
      mutate(async () => {
        const fd = new FormData(e.target);
        const pdf = await file64(fd.get("pdf"));
        const signers = [...document.querySelectorAll(".signerrow")].map((r) =>
          Object.fromEntries(
            [...r.querySelectorAll("[data-field]")].map((x) => [
              x.dataset.field,
              x.dataset.field === "email" ? x.value : Number(x.value),
            ]),
          ),
        );
        if (fd.get("external_email"))
          signers.push({
            party: "external",
            email: fd.get("external_email"),
            name: fd.get("external_name"),
            page: Number(fd.get("external_page")),
            x: Number(fd.get("external_x")),
            y: Number(fd.get("external_y")),
            w: Number(fd.get("external_w")),
            h: Number(fd.get("external_h")),
          });
        await post("/documents", { title: fd.get("title"), pdf, signers }, { key: form.dataset.key });
        forget(form.dataset.key);
        await close();
        await reload();
        toast("Document assigned");
      });
    };
  },
  "pdf-preview": () => mutate(showPdfPreview),
  "place-signer"(id, e) {
    previewSelection = e.target.closest(".signerrow");
    $("#pdf-preview-status").textContent = pdfPreview
      ? "Click the PDF page to place this field."
      : "Load a page preview, then click the PDF page.";
  },
  "add-signer": () => {
    addSigner();
    previewSelection = $("#signerfields").lastElementChild;
    drawPreviewFields();
  },
  "remove-signer"(id, e) {
    e.target.closest(".signerrow").remove();
    if (!previewSelection?.isConnected) previewSelection = $("#signerfields").firstElementChild;
    drawPreviewFields();
  },
  sign(id) {
    const [rid, i] = id.split("|");
    const r = rec(rid);
    modal(
      "Sign as " + state.me.name,
      `<p>Field ${Number(i) + 1}. Open the actual PDF, then consent to placing your signature on it.</p>${button("Open actual PDF", "pdf-open", rid)}<form id="signform" class="form">${select("Method", "method", ["electronic", "drawn", "saved"], "electronic")}<canvas id="signature" width="600" height="160" aria-label="Signature drawing area">
        </canvas>${button("Clear drawing", "clear-drawing")}<label><input class="checkbox" type="checkbox" name="save_template"> Save drawn signature for future use</label>
        <label><input class="checkbox" type="checkbox" name="consent" required> I reviewed the document and consent to sign this assigned field.</label>
        <button class="primary">Execute signature</button></form>`,
    );
    canvasDraw();
    $("#signform").onsubmit = (e) => {
      e.preventDefault();
      mutate(async () => {
        const f = new FormData(e.target);
        await post("/documents/" + rid + "/sign", {
          revision: r.revision,
          field: Number(i),
          method: f.get("method"),
          image: $("#signature").toDataURL("image/png"),
          save_template: f.has("save_template"),
          consent: f.has("consent"),
        });
        await reload(() => documentView(rec(rid)));
        toast("Signature executed");
      });
    };
  },
  "clear-drawing"() {
    const c = $("#signature");
    c.getContext("2d").clearRect(0, 0, c.width, c.height);
  },

  "new-user"(email) {
    const user = state.adminUsers.find((u) => u.email === email);
    const roles = user?.roles || ["employee"];
    const pending = state.cat.directory_link_required && !user?.linked;
    formModal(
      user ? "Edit employee" : "Enroll employee",
      field("Work email", "email", user?.email || "", "email", true) +
        field("Display name", "name", user?.name || "", "text", true) +
        `<fieldset class="wide"><legend>Roles · select all that apply</legend><div class="role-grid">${ROLES.map((k) => `<label><input type="checkbox" class="checkbox" name="roles" value="${k}" ${roles.includes(k) ? "checked" : ""}>${esc(label(k))}</label>`).join("")}</div></fieldset>` +
        (pending
          ? '<p class="wide notice">Access stays off until IT links the verified company sign-in. You can save roles now.</p><details class="wide"><summary>IT only · Link company sign-in</summary>' +
            field("Verified company account ID", "verified") +
            "</details>"
          : "") +
        `<label class="wide"><input type="checkbox" class="checkbox" name="enabled" ${(user?.enabled ?? true) ? "checked" : ""}> Enable access when linked</label>`,
      async (fd) => {
        const assigned = fd.getAll("roles");
        if (!assigned.length) throw new Error("Choose at least one role.");
        const address = fd.get("email").trim().toLowerCase();
        if (!user && state.adminUsers.some((u) => u.email === address))
          throw new Error("Already enrolled. Choose Edit roles beside that employee.");
        return post("/admin/users", {
          email: address,
          name: fd.get("name"),
          roles: assigned,
          enabled: fd.has("enabled"),
          ...(fd.get("verified") ? { subject: fd.get("verified") } : {}),
        });
      },
      "Employee access saved",
    );
    if (user) $("#generic #email").readOnly = true;
  },
  "new-location"() {
    formModal(
      "New canonical location",
      field("Name", "name", "", "text", true) +
        ["MaintainX", "Ignition", "Samsara", "GSNumber", "BusinessCentral"]
          .map((k) => field(k + " identifier", k))
          .join(""),
      (fd) =>
        post("/admin/locations", {
          name: fd.get("name"),
          external_ids: Object.fromEntries([...fd].filter(([k, v]) => k !== "name" && v)),
        }),
      "Location added",
    );
  },
  async "notice-status"() {
    const a = await get("/operations/notice-status");
    modal(
      "Acknowledgement report",
      table(
        ["Notice", "Revision", "Operator", "Acknowledged"],
        a.map((x) => [
          esc(x.title),
          esc(x.revision),
          esc(name(x.email)),
          esc(x.acknowledged ? fmt(x.acknowledged) : "Pending"),
        ]),
      ),
    );
  },
  "task-progress"(id) {
    const r = rec(id);
    formModal(
      "Update task progress",
      field("Progress 0–100", "progress", r.payload.progress || 0, "number", true, "100 closes the task."),
      (fd) => post("/tasks/" + id + "/progress", { revision: r.revision, progress: Number(fd.get("progress")) }),
      "Progress recorded",
    );
  },
  async "sop-ack"(id) {
    await post("/sop/" + id + "/ack", { revision: rec(id).revision });
    await reload(() => openRecord(rec(id)));
    toast("SOP acknowledgement recorded");
  },
  "audit-more": () => loadAudit(state.auditNext),

  "download-template"(format) {
    return download("/schedule/template?format=" + format, null, "SLIOps-Schedule." + format);
  },
  "schedule-import"() {
    modal(
      "Import employee schedule",
      `<div class="row">${button("Excel template", "download-template", "xlsx")}${button("CSV template", "download-template", "csv")}</div>
      <p>Use one row per employee and site. Group ${state.cat.policy.shift_operators} operators with the same date, hours and Day or Night label. Excel includes employee and site lists. Enter Central time as HH:MM and dates as YYYY-MM-DD.</p>
        <form id="schedule-import-form" class="form"><label for="schedule-file">Schedule file</label>
          <input id="schedule-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required>
        <button class="primary">Validate and preview</button></form><div id="schedule-preview">
          </div>`,
    );
    $("#schedule-file").onchange = () => {
      $("#schedule-preview").replaceChildren();
      $("#modalerror").replaceChildren();
    };
    $("#schedule-import-form").onsubmit = (e) => {
      e.preventDefault();
      mutate(async () => {
        $("#schedule-preview").replaceChildren();
        const file = $("#schedule-file").files[0];
        if (!file || file.size > 2_000_000) throw new Error("Choose a CSV or XLSX under 2 MB");
        const source = file.name.toLowerCase().endsWith(".xlsx")
          ? { xlsx: await file64(file) }
          : { csv: await file.text() };
        source.include_duties = true;
        const preview = await post("/schedule/import", source);
        if (!e.target.isConnected || $("#schedule-file").files[0] !== file) return;
        $("#schedule-preview").innerHTML = card(
          "Validated preview",
          table(
            ["Shift", "Start (CT)", "End (CT)", "Operators and sites"],
            preview.shifts.map((r) => [
              esc(r.shift_type),
              esc(fmt(r.start)),
              esc(fmt(r.end)),
              esc(r.assignments.map((a) => name(a.email) + " — " + a.locations.map(locName).join(", ")).join("; ")),
            ]),
          ) +
            ((preview.duties || []).length
              ? table(
                  ["Duty", "Employee", "Start (CT)", "End (CT)"],
                  preview.duties.map((d) => [esc(d.category), esc(name(d.email)), esc(fmt(d.start)), esc(fmt(d.end))]),
                )
              : "") +
            `<button type="button" class="primary" id="confirm-import">Publish ${preview.count} ${preview.duties?.length ? "schedule record(s)" : "shift(s)"}</button>`,
        );
        $("#confirm-import").onclick = () =>
          mutate(async () => {
            if ($("#schedule-file").files[0] !== file) throw new Error("Preview this file before publishing.");
            await post("/schedule/import", { ...source, publish: true, fingerprint: preview.fingerprint });
            await close();
            await reload();
            toast("Schedule published");
          });
      });
    };
  },
  amend(id) {
    const r = rec(id);
    modal("Amend " + r.title, entryForm(r.kind, r, true));
    attachForms();
  },
  "shift-complete"(id) {
    ACTIONS.shiftLifecycle(id, "completed");
  },
  "shift-cancel"(id) {
    ACTIONS.shiftLifecycle(id, "cancelled");
  },
  shiftLifecycle(id, target) {
    const r = rec(id);
    formModal(
      target === "completed" ? "Complete shift" : "Cancel future shift",
      area("Reason", "reason", "", true),
      (fd) => post("/schedule/" + id + "/lifecycle", { revision: r.revision, state: target, reason: fd.get("reason") }),
      "Shift " + target,
    );
  },
  "workflow-new"() {
    workflowEditor();
  },
  "workflow-edit"(id) {
    workflowEditor(rec(id));
  },
  "workflow-start"(id) {
    const r = rec(id);
    const fields = r.payload.fields || [];
    const controls = fields
      .map((f) =>
        f.kind === "long"
          ? area(f.label, f.key, "", f.required)
          : f.kind === "yes_no"
            ? select(
                f.label,
                f.key,
                [
                  { value: "yes", label: "Yes" },
                  { value: "no", label: "No" },
                ],
                "",
                { optional: !f.required },
              )
            : field(
                f.label,
                f.key,
                "",
                f.kind === "number" ? "number" : f.kind === "date" ? "date" : "text",
                f.required,
              ),
      )
      .join("");
    formModal(
      "Start " + r.title,
      area("Request details", "details", "", true) + controls,
      (fd, key) =>
        post(
          "/workflows/start",
          {
            template_id: id,
            revision: r.revision,
            details: fd.get("details"),
            values: Object.fromEntries(
              fields.map((f) => [
                f.key,
                f.kind === "number" && fd.get(f.key) !== "" ? Number(fd.get(f.key)) : fd.get(f.key),
              ]),
            ),
          },
          { key },
        ),
      "Workflow started",
    );
  },
  "workflow-retire"(id) {
    const r = rec(id);
    formModal(
      "Retire workflow definition",
      area("Reason", "reason", "", true),
      (fd) => post("/workflows/templates/" + id + "/retire", { revision: r.revision, reason: fd.get("reason") }),
      "Definition retired",
    );
  },
  "workflow-advance"(id) {
    const r = rec(id),
      step = r.payload.steps[r.payload.current_step];
    formModal(
      step.label,
      select("Outcome", "result", step.kind === "decision" ? ["yes", "no"] : ["complete"]) +
        area("Comment", "comment", "", step.kind === "decision"),
      (fd, key) =>
        post(
          "/workflows/" + id + "/advance",
          { revision: r.revision, result: fd.get("result"), comment: fd.get("comment") },
          { key },
        ),
      "Step recorded",
    );
  },
  async "handover-ack"(id) {
    await post("/operations/handovers/" + id + "/ack", { revision: rec(id).revision });
    await reload(() => openRecord(rec(id)));
    toast("Handover acknowledged");
  },
  reopen(id) {
    const r = rec(id);
    formModal(
      "Reopen " + r.title,
      area("Reason (recorded in the audit trail)", "reason", "", true),
      (fd) => post("/records/" + id + "/reopen", { revision: r.revision, reason: fd.get("reason") }),
      "Record reopened",
    );
  },
  async "mx-discovery"() {
    const x = await get("/integrations/maintainx");
    state.discovery = x;
    const index = new Map(x.locations.map((l) => [l.id, l]));
    const path = (l) => {
      const names = [],
        seen = new Set();
      while (l && !seen.has(l.id) && seen.size < 40) {
        names.unshift(l.name);
        seen.add(l.id);
        l = index.get(l.parent_id);
      }
      return names.join(" / ");
    };
    const tree = x.locations.map((l) => ({ ...l, path: path(l) })).sort((a, b) => a.path.localeCompare(b.path));
    modal(
      "MaintainX discovery",
      `<p>Mapped sites: ${esc(x.mapped_site_count ?? "Unknown")} · Work orders in snapshot: ${esc(x.work_order_count ?? "Unknown")}</p><p class="hint">${x.api_process_credentials_present ? "Credentials present in the API process; this is not a verified connection." : "No credentials visible to the API process. The separate snapshot worker may have its own configuration."} ${x.live_work_order_write_implemented ? "" : "Live work order creation is not implemented."}</p>` +
      (x.sync_status?.status === "failed"
        ? '<p class="notice">The latest refresh failed. Check access and retry the sync. Previously linked sites are preserved.</p>'
        : "") +
        (x.snapshot
          ? `<p>Snapshot ${esc(fmt(x.snapshot.captured_at))} · ${x.snapshot.location_count} locations · ${x.snapshot.asset_count} assets. Link the sites your team uses. Child locations and equipment inherit the parent site.</p>` +
            table(
              ["Location path", "MaintainX ID", "Mapping"],
              tree.map((l) => [
                esc(l.path),
                esc(l.id),
                l.mapped ? badge("Mapped", "published") : button("Link site", "link-site", l.id),
              ]),
            )
          : empty("No completed MaintainX sync. Ask IT to connect this environment and run the first sync.")),
    );
  },
  "link-site"(id) {
    const x = state.discovery;
    const l = x.locations.find((row) => row.id === id);
    const eligible = state.cat.locations.filter((site) => !site.external_ids.MaintainX);
    formModal(
      "Link " + l.name,
      select(
        "SLIOps site",
        "site",
        [
          { value: "__new__", label: "Create site · " + l.name },
          ...eligible.map((site) => ({ value: site.id, label: site.name })),
        ],
        eligible.find((site) => site.name.toLowerCase() === l.name.toLowerCase())?.id || "",
      ) +
        '<label class="wide"><input class="checkbox" type="checkbox" name="confirm" required> I verified this site and its equipment mapping.</label>',
      (fd) =>
        post("/admin/locations/link-maintainx", {
          snapshot: x.snapshot.id,
          maintainx_id: id,
          site_id: fd.get("site") === "__new__" ? null : fd.get("site"),
          approve: fd.has("confirm"),
        }),
      "Site linked",
    );
  },
  async "ack-inline"(id) {
    const [rid, revision] = id.split("|");
    await post("/notices/" + rid + "/ack", { revision: Number(revision) });
    state.notices = await get("/notices");
    inlineNotices();
    toast("Acknowledgement recorded");
  },
};

export function handle(act, id, e) {
  const fn = ACTIONS[act];
  if (!fn) return Promise.resolve();
  return Promise.resolve(fn(id, e)).catch(showError);
}
