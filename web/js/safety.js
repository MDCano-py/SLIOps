// Safety form schemas and instances. Definitions come from an imported contract, not a built-in template.
import {
  $,
  esc,
  state,
  by,
  people,
  name,
  fmt,
  has,
  newKey,
  post,
  put,
  upsert,
  fromCentralInput,
  toCentralInput,
} from "./core.js";
import { badge, button, primary, card, empty, field, select, area, modal, Autosaver, onClose } from "./components.js";

const inputType = (field) =>
  field.type === "number"
    ? "number"
    : field.type === "date"
      ? "date"
      : field.type === "datetime"
        ? "datetime-local"
        : "text";

function control(item, value, kind) {
  const current = item.type === "datetime" && value ? toCentralInput(value) : (value ?? "");
  if (item.type === "long")
    return `<div class="wide"><label>${esc(item.label)}${item.required ? ' <span class="req">*</span>' : ""}</label>
      <textarea data-kind="${kind}" data-key="${esc(item.key)}" data-type="long">${esc(current)}</textarea></div>`;
  if (item.type === "yes_no" || item.type === "choice") {
    const options =
      item.type === "yes_no"
        ? [
            { value: "yes", label: "Yes" },
            { value: "no", label: "No" },
          ]
        : item.options.map((option) => ({ value: option, label: option }));
    return select(item.label, item.key, options, current, { optional: !item.required }).replace(
      `<select id="${esc(item.key)}" name="${esc(item.key)}"`,
      `<select id="${esc(item.key)}" data-kind="${kind}" data-key="${esc(item.key)}" data-type="${esc(item.type)}"`,
    );
  }
  return field(item.label, item.key, current, inputType(item), item.required).replace(
    `<input id="${esc(item.key)}" name="${esc(item.key)}"`,
    `<input id="${esc(item.key)}" data-kind="${kind}" data-key="${esc(item.key)}" data-type="${esc(item.type)}"`,
  );
}

function lineRow(section, row = {}) {
  return `<div class="fieldgrid" data-line>${section.repeat.columns
    .map((column) => control(column, row[column.key], "column"))
    .join("")}${button("Remove line", "safety-remove-line")}</div>`;
}

export function collectSafety(form) {
  const read = (el) => {
    if (el.dataset.type === "number") return el.value === "" ? "" : Number(el.value);
    if (el.dataset.type === "datetime") return el.value ? fromCentralInput(el.value) : "";
    return el.value;
  };
  const fields = {};
  form.querySelectorAll("[data-kind=field]").forEach((el) => {
    fields[el.dataset.key] = read(el);
  });
  const lines = {};
  form.querySelectorAll("[data-lines]").forEach((host) => {
    lines[host.dataset.lines] = [...host.querySelectorAll("[data-line]")]
      .map((row) => {
        const item = {};
        row.querySelectorAll("[data-kind=column]").forEach((el) => {
          item[el.dataset.key] = read(el);
        });
        return item;
      })
      .filter((row) => Object.values(row).some((value) => value !== "" && value !== null));
  });
  const signers = {},
    approvers = {};
  form.querySelectorAll("[data-kind=signer]").forEach((el) => {
    if (el.value) signers[el.dataset.role] = el.value;
  });
  form.querySelectorAll("[data-kind=approver]").forEach((el) => {
    if (el.value) approvers[el.dataset.role] = el.value;
  });
  return { fields, lines, signers, approvers };
}

export function openSafetyEditor(schema, record = null, { amend = false } = {}) {
  const definition = record?.payload?.definition || schema.definition;
  const values = record?.payload || { fields: {}, lines: {}, signers: {}, approvers: {} };
  const sections = definition.sections
    .map((section) => {
      const when = section.when
        ? `<p class="hint">Shown when ${esc(section.when.field)} is ${esc(section.when.equals)}.</p>`
        : "";
      const fields = (section.fields || []).map((item) => control(item, values.fields?.[item.key], "field")).join("");
      const table = section.repeat
        ? `<div data-lines="${esc(section.key)}" data-min="${section.repeat.min}">${(values.lines?.[section.key]?.length
            ? values.lines[section.key]
            : [{}]
          )
            .map((row) => lineRow(section, row))
            .join("")}</div>${button("Add line", "safety-add-line", section.key)}`
        : "";
      return card(section.title, when + fields + table);
    })
    .join("");
  const assignments =
    definition.signatures
      .map((item) =>
        select(item.label, "signer-" + item.role, people(), values.signers?.[item.role] || "", {
          optional: !item.required,
        }).replace(
          `<select id="signer-${esc(item.role)}" name="signer-${esc(item.role)}"`,
          `<select id="signer-${esc(item.role)}" data-kind="signer" data-role="${esc(item.role)}"`,
        ),
      )
      .join("") +
    definition.approvals
      .map((item) =>
        select(item.label, "approver-" + item.role, people(), values.approvers?.[item.role] || "", {
          optional: !item.required,
        }).replace(
          `<select id="approver-${esc(item.role)}" name="approver-${esc(item.role)}"`,
          `<select id="approver-${esc(item.role)}" data-kind="approver" data-role="${esc(item.role)}"`,
        ),
      )
      .join("");
  modal(
    definition.title,
    `<p class="hint">${esc(definition.form_key)} · schema version ${esc(schema.version || record?.payload?.schema_version)} · ${esc(
      schema.approval_reference || record?.payload?.approval_reference || "draft definition",
    )}</p><form id="safety-editor" class="form" data-schema="${esc(schema.id || record?.payload?.schema_id)}" data-title="${esc(
      record?.title || definition.title,
    )}" data-key="${esc(newKey())}" ${record ? `data-id="${esc(record.id)}" data-revision="${esc(record.revision)}"` : ""} data-amend="${
      amend ? "1" : ""
    }">${sections}${card("Signatures and approvals", assignments)}${
      amend ? area("Amendment reason", "reason", "", true) : ""
    }<label><input class="checkbox" type="checkbox" name="sign_now"> Sign my assigned roles with this submission</label>
      <p class="autosave"></p><div class="btnrow"><button type="button" id="safety-save">Save draft</button><button class="primary">${
        amend ? "Save amendment" : "Submit"
      }</button></div></form>`,
  );
  const form = $("#safety-editor");
  const saver = new Autosaver(() => persistSafety(form), form.querySelector(".autosave"));
  form.autosaver = saver;
  if (!amend) {
    form.addEventListener("input", () => saver.touch());
    onClose(() => (form.isConnected ? saver.flush() : undefined));
  }
  $("#safety-save").onclick = () => saver.flush();
  form.onsubmit = (event) => {
    event.preventDefault();
    saver.flush().then(() => submitSafety(form, amend));
  };
}

async function persistSafety(form) {
  if (form.dataset.amend === "1") return;
  const body = { title: form.dataset.title, values: collectSafety(form) };
  const record = form.dataset.id
    ? await put(`/safety-forms/${form.dataset.id}`, { ...body, revision: Number(form.dataset.revision) })
    : await post("/safety-forms", { ...body, schema_id: form.dataset.schema }, { key: form.dataset.key });
  form.dataset.id = record.id;
  form.dataset.revision = record.revision;
  upsert(record);
}

async function submitSafety(form, amend) {
  const { mutate, close, toast } = await import("./components.js");
  const { refresh } = await import("./core.js");
  const { render } = await import("./views.js");
  await mutate(async () => {
    if (!form.dataset.id) await persistSafety(form);
    const values = collectSafety(form);
    const signRoles = form.querySelector("[name=sign_now]").checked
      ? Object.entries(values.signers)
          .filter(([, email]) => email === state.me.email)
          .map(([role]) => role)
      : [];
    const body = {
      revision: Number(form.dataset.revision),
      values,
      sign_roles: signRoles,
      consent: signRoles.length > 0,
      method: "electronic",
    };
    const record = amend
      ? await post(`/safety-forms/${form.dataset.id}/amend`, {
          ...body,
          reason: form.querySelector("[name=reason]").value,
        })
      : await post(`/safety-forms/${form.dataset.id}/submit`, body);
    upsert(record);
    await close();
    await refresh();
    render();
    toast(amend ? "Amendment recorded" : "Safety form submitted");
  });
}

export function safetyPanel() {
  const schemas = state.cat?.safety_schemas || [];
  const mine = by("safety_form");
  const published = schemas.filter((schema) => schema.status === "published" || schema.approval_reference);
  return (
    `<div class="section">${card(
      "Safety and transport forms",
      `<p class="hint">BOL, JSA Full, JSA Lite and Safe Work Permit use a published definition. A recovered field list is not an approved form. Publishing stores the approval reference; it does not replace HSE or transport acceptance.</p>` +
        (has("high_admin") ? primary("Import form definition", "safety-import") : "") +
        (published.length
          ? `<div class="grid three">${published
              .map((schema) =>
                card(
                  schema.title,
                  `<p>${esc(schema.form_key)} · version ${schema.version}</p>${primary("Start", "safety-new", schema.id)}`,
                ),
              )
              .join("")}</div>`
          : empty("No published safety form revision.")) +
        (has("high_admin") ? button("Review definitions", "safety-definitions") : ""),
    )}</div>` +
    `<div class="section">${card(
      "My safety forms",
      mine.length
        ? mine
            .map(
              (record) =>
                `<p>${esc(record.title)} · ${esc(record.state)} · revision ${record.revision} ${button("Open", "open", record.id)}</p>`,
            )
            .join("")
        : empty("No safety forms yet."),
    )}</div>`
  );
}

export function showSafetyRecord(record) {
  const payload = record.payload;
  const mine = record.owner === state.me.email;
  const unsigned = Object.entries(payload.signers || {}).filter(([role]) => !payload.signed?.[role]);
  const mySign = unsigned.find(([, email]) => email === state.me.email);
  const myApproval = Object.entries(payload.approvers || {}).find(
    ([role, email]) => email === state.me.email && !payload.decisions?.[role],
  );
  const actions = [
    record.state === "draft" || record.state === "returned"
      ? mine
        ? button("Continue", "safety-edit", record.id)
        : ""
      : "",
    record.state === "pending_signatures" && mySign ? primary("Sign", "safety-sign", record.id + "|" + mySign[0]) : "",
    record.state === "pending_approval" && myApproval
      ? primary("Decide", "safety-decide", record.id + "|" + myApproval[0])
      : "",
    ["approved", "returned"].includes(record.state) && (mine || has("high_admin"))
      ? button("Amend", "safety-amend", record.id)
      : "",
    payload.form_key === "swp" && record.state === "approved"
      ? button("Record permit use", "safety-use", record.id)
      : "",
    record.state !== "archived" && (mine || has("high_admin")) ? button("Archive", "safety-archive", record.id) : "",
    button("Save PDF", "export-pdf", record.id),
    button("History", "history", record.id),
  ].join("");
  modal(
    record.title,
    `<p>${badge(record.state)} ${esc(payload.form_key)} · schema v${esc(payload.schema_version)} · approval ${esc(
      payload.approval_reference || "—",
    )}</p><p class="hint">Layout safety-form-v1 · ${esc(payload.schema_hash || "")}</p>${sectionsHtml(payload)}<h3>Signatures</h3>${Object.entries(
      payload.signers || {},
    )
      .map(([role, email]) => {
        const signed = payload.signed?.[role];
        return `<p>${esc(role)}: ${esc(name(email))}${signed ? ` · signed ${esc(fmt(signed.at))} · ${esc(signed.method)}` : " · pending"}</p>`;
      })
      .join("")}<h3>Approvals</h3>${
      Object.entries(payload.approvers || {})
        .map(([role, email]) => {
          const decision = payload.decisions?.[role];
          return `<p>${esc(role)}: ${esc(name(email))}${decision ? ` · ${esc(decision.decision)} ${esc(fmt(decision.at))}` : " · pending"}</p>`;
        })
        .join("") || "<p>None required.</p>"
    }${payload.amendment ? `<p>Amendment: ${esc(payload.amendment.reason)}</p>` : ""}<div class="btnrow">${actions}</div>`,
  );
}

function sectionsHtml(payload) {
  return (payload.definition?.sections || [])
    .map((section) => {
      const active = !section.when || payload.fields?.[section.when.field] === section.when.equals;
      if (!active) return `<h3>${esc(section.title)}</h3><p>Not applicable</p>`;
      const fields = (section.fields || [])
        .map((item) => `<p><b>${esc(item.label)}</b><br>${esc(payload.fields?.[item.key] ?? "—")}</p>`)
        .join("");
      const lines = (payload.lines?.[section.key] || [])
        .map(
          (row, index) =>
            `<p>Line ${index + 1}: ${esc(section.repeat.columns.map((column) => `${column.label}: ${row[column.key] ?? ""}`).join("; "))}</p>`,
        )
        .join("");
      return `<h3>${esc(section.title)}</h3>${fields}${lines}`;
    })
    .join("");
}

export function addSafetyLine(sectionKey) {
  const host = document.querySelector(`[data-lines="${CSS.escape(sectionKey)}"]`);
  const row = host?.querySelector("[data-line]");
  if (!host || !row) return;
  const copy = row.cloneNode(true);
  copy.querySelectorAll("input,select,textarea").forEach((el) => {
    el.value = "";
  });
  host.append(copy);
  $("#safety-editor")?.autosaver?.touch();
}

export function removeSafetyLine(event) {
  const row = event.target.closest("[data-line]");
  const host = row?.parentElement;
  if (!row || !host || host.querySelectorAll("[data-line]").length <= 1) return;
  row.remove();
  $("#safety-editor")?.autosaver?.touch();
}
