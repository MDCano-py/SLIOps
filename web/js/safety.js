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
import { snapshot, restore, stash, forget, pendingCopies } from "./recovery.js";
import { badge, button, primary, card, empty, field, select, area, modal, Autosaver, showError } from "./components.js";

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
    return select(item.label, item.key, options, current, { optional: !item.required, placeholder: "Select…" }).replace(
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
    if (el.closest("[hidden]")) return;
    fields[el.dataset.key] = read(el);
  });
  const lines = {};
  form.querySelectorAll("[data-lines]").forEach((host) => {
    if (host.closest("[hidden]")) return;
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

export function openSafetyEditor(schema, record = null, { amend = false, reference = false, copy = null } = {}) {
  const definition = record?.payload?.definition || schema.definition;
  const values = record?.payload || { fields: {}, lines: {}, signers: {}, approvers: {} };
  if (!record) {
    for (const section of definition.sections)
      for (const item of section.fields || []) {
        if (item.semantic === "employee") values.fields[item.key] = state.me.name;
      }
  }
  const sections = definition.sections
    .map((section) => {
      const fields = (section.fields || []).map((item) => control(item, values.fields?.[item.key], "field")).join("");
      const table = section.repeat
        ? `<div data-lines="${esc(section.key)}" data-min="${section.repeat.min}">${(values.lines?.[section.key]?.length
            ? values.lines[section.key]
            : [{}]
          )
            .map((row) => lineRow(section, row))
            .join("")}</div>${button("Add line", "safety-add-line", section.key)}`
        : "";
      return `<section data-block="${esc(section.key)}">${card(section.title, `<div class="fieldgrid">${fields}</div>` + table)}</section>`;
    })
    .join("");
  const owner = record?.owner || state.me.email;
  const candidates = state.cat.safety_assignment_options?.[schema.id || record?.payload?.schema_id];
  const forRole = (group, item) => people().filter((p) => !candidates?.[group]?.[item.role] || candidates[group][item.role].includes(p.value));
  const assignments =
    definition.signatures
      .map((item) =>
        select(item.label, "signer-" + item.role, forRole("signatures", item), values.signers?.[item.role] || "", {
          optional: !item.required,
        }).replace(
          `<select id="signer-${esc(item.role)}" name="signer-${esc(item.role)}"`,
          `<select id="signer-${esc(item.role)}" data-kind="signer" data-role="${esc(item.role)}"`,
        ),
      )
      .join("") +
    definition.approvals
      .map((item) =>
        select(item.label, "approver-" + item.role, forRole("approvals", item).filter((p) => p.value !== owner), values.approvers?.[item.role] || "", {
          optional: !item.required,
        }).replace(
          `<select id="approver-${esc(item.role)}" name="approver-${esc(item.role)}"`,
          `<select id="approver-${esc(item.role)}" data-kind="approver" data-role="${esc(item.role)}"`,
        ),
      )
      .join("");
  const formKey = definition.form_key;
  const title = reference ? names[formKey][0] : definition.title.replace(/\s*\(recovered draft\)$/i, "");
  const exit = reference ? button("Close reference", "go", "Forms") : button("Back to Forms", "go", "Forms");
  state.page = "Forms";
  state.safetyWorkspace = formKey || schema.id;
  $("#content").innerHTML = `<div class="safety-workspace request-workspace stack">
    <div class="head"><div><p class="crumb">Forms / Safety and transport</p><h1>${esc(title)}</h1>
      <p class="byline">Prepared by <b>${esc(record?.payload?.prepared_by?.name || state.me.name)}</b></p>
      ${reference ? '<p class="notice">Reference only. You can try these fields in this tab. This copy cannot authorize work or be submitted.</p>' : `<p class="sub">Template version ${esc(schema.version || record?.payload?.schema_version)}${schema.approval_reference || record?.payload?.approval_reference ? " · " + esc(schema.approval_reference || record?.payload?.approval_reference) : ""}</p>`}
    </div>${exit}</div>
    <form id="safety-editor" class="form entry" data-schema="${esc(schema.id || record?.payload?.schema_id)}" data-title="${esc(
      record?.title || title,
    )}" data-key="${esc(newKey())}" ${record ? `data-id="${esc(record.id)}" data-revision="${esc(record.revision)}"` : ""} data-amend="${
      amend ? "1" : ""
    }">${sections}${reference ? card("Required roles", [...definition.signatures, ...definition.approvals].map((x) => esc(x.label)).join(" · ")) : card("Signatures and approvals", `<div class="p3-sign-guide"><strong>1. Assign · 2. Sign · 3. Approve · 4. Export</strong><p>Assign each required signer and an independent approver. Your own assigned signature can be recorded with explicit consent below. Other employees sign in My Work. Approvers cannot be the requester or a signer. The form is not complete until all required steps finish.</p><p id="p3-sign-error" role="status" class="hint"></p></div><div class="fieldgrid">${assignments}</div>`)}
    ${amend ? area("Amendment reason", "reason", "", true) : ""}
    ${reference ? "" : '<label><input class="checkbox" type="checkbox" name="sign_now"> I consent to electronically sign my own assigned signature roles on submission</label>'}
    <div class="btnrow sticky-save"><span class="autosave" aria-live="polite"></span>
    ${reference ? "" : `${amend ? "" : '<button type="button" id="safety-save">Save draft</button>'}<button class="primary" type="submit">${amend ? "Save amendment" : "Submit"}</button>`}</div></form>
  </div>`;
  $("#crumb").textContent = "Forms · " + title;
  document.querySelectorAll("nav button.nav").forEach((el) => {
    const on = el.dataset.id === "Forms";
    el.classList.toggle("active", on);
    if (on) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
  const form = $("#safety-editor");
  const update = () => {
    const signedBy = new Set([...form.querySelectorAll("[data-kind=signer]")].map((el) => el.value).filter(Boolean));
    const invalid = [];
    for (const select of form.querySelectorAll("[data-kind=approver]")) {
      for (const option of select.options) {
        option.disabled = !!option.value && (signedBy.has(option.value) || option.value === owner);
      }
      const conflict = !!select.value && (signedBy.has(select.value) || select.value === owner);
      select.setCustomValidity(conflict ? "Choose an independent approver who is not a signer or requester." : "");
      if (conflict) invalid.push(select);
    }
    const hint = form.querySelector("#p3-sign-error");
    if (hint) hint.textContent = invalid.length ? "Choose a different approver before saving or submitting. A signer cannot approve the same form." : "Select an eligible, independent reviewer. Required roles must be filled before submission.";
    const consent = form.querySelector("[name=sign_now]");
    if (consent) {
      consent.disabled = !signedBy.has(state.me.email);
      if (consent.disabled) consent.checked = false;
    }
    for (const section of definition.sections) {
      const block = form.querySelector(`[data-block="${CSS.escape(section.key)}"]`);
      const when = section.when;
      const parent = when && form.querySelector(`[data-kind="field"][data-key="${CSS.escape(when.field)}"]`);
      block.hidden = !!when && parent?.value !== String(when.equals);
      block.querySelectorAll("input,select,textarea").forEach((el) => {
        el.disabled = block.hidden;
      });
    }
  };
  if (copy) {
    for (const host of form.querySelectorAll("[data-lines]")) {
      const count = copy.meta.counts?.[host.dataset.lines] || 1;
      const row = host.firstElementChild;
      host.replaceChildren(...Array.from({ length: count }, () => row.cloneNode(true)));
    }
    restore(form, copy);
  }
  update();
  form.buffer = () =>
    stash(form, "safety", definition.title, snapshot(form), {
      schema: form.dataset.schema,
      key: definition.form_key,
      amend,
      reference,
      counts: Object.fromEntries(
        [...form.querySelectorAll("[data-lines]")].map((host) => [host.dataset.lines, host.childElementCount]),
      ),
    });
  if (!amend && !reference) {
    form.autosaver = new Autosaver(() => persistSafety(form), form.querySelector(".autosave"), 750);
    $("#safety-save").onclick = async () => {
      try {
        if (!form.dataset.id) form.autosaver.touch();
        await form.autosaver.flush();
      } catch (e) {
        showError(e);
      }
    };
  }
  const changed = () => {
    update();
    form.buffer();
    form.autosaver?.touch();
  };
  form.addEventListener("input", changed);
  form.addEventListener("change", changed);
  if (copy) changed();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (reference) return;
    try {
      await form.autosaver?.flush();
      await submitSafety(form, amend);
    } catch (e) {
      showError(e);
    }
  };
}

async function persistSafety(form) {
  if (form.dataset.amend === "1") return;
  if ([...form.querySelectorAll("[data-kind=approver]")].some((el) => el.validity.customError))
    throw new Error("Choose an independent approver before saving.");
  const body = { title: form.dataset.title, values: collectSafety(form) };
  const record = form.dataset.id
    ? await put(`/safety-forms/${form.dataset.id}`, { ...body, revision: Number(form.dataset.revision) })
    : await post("/safety-forms", { ...body, schema_id: form.dataset.schema }, { key: form.dataset.key });
  form.dataset.id = record.id;
  form.dataset.revision = record.revision;
  upsert(record);
  if (form.autosaver?.dirty) form.buffer();
  else forget(form.dataset.key);
}

async function submitSafety(form, amend) {
  const { mutate, toast } = await import("./components.js");
  const { refresh } = await import("./core.js");
  const { render } = await import("./views.js");
  await mutate(async () => {
    if (!form.dataset.id) await persistSafety(form);
    const values = collectSafety(form);
    const signRoles = form.querySelector("[name=sign_now]")?.checked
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
    forget(form.dataset.key);
    state.safetyWorkspace = null;
    state.page = "Forms";
    state.tab = "My submissions";
    await refresh();
    render();
    toast(amend ? "Amendment recorded" : "Safety form submitted");
  });
}

const names = {
  swp: ["Safe Work Permit", "Review the job, permit times and applicable work sections."],
  jsa_full: ["JSA Full", "Document the crew, job steps, hazards, controls and PPE."],
  jsa_lite: ["JSA Lite", "Record the work, job steps and precautions for a routine task."],
  bol: ["Bill of Lading", "Enter shipment, carrier, destination and material details."],
};
export function safetyPanel() {
  const published = (state.cat.safety_schemas || []).filter((s) => s.status === "published");
  const mine = by("safety_form").filter((r) => r.owner === state.me.email || r.audience.includes(state.me.email));
  const cards = Object.entries(names)
    .map(([k, [title, desc]]) => {
      const live = published.find((s) => s.form_key === k);
      const draft = mine.find(
        (r) => r.owner === state.me.email && r.payload.schema_id === live?.id && r.state === "draft",
      );
      const preview = pendingCopies().find((d) => d.kind === "safety" && d.meta.reference && d.meta.key === k);
      return `<article class="card form-tile safety-tile"><div class="row">${badge(live ? "Published · v" + live.version : "Reference", live ? "published" : "draft")}</div><h3>${esc(title)}</h3><p>${esc(desc)}</p><div class="row">${live ? primary("Start", "safety-new", live.id) : preview ? button("Resume reference", "recover", preview.token) : button("View form", "safety-reference", k)}${draft ? button("Resume draft", "safety-edit", draft.id) : ""}</div></article>`;
    })
    .join("");
  return `<section class="form-group"><h2>Safety and transport</h2>
    ${published.length < 4 ? `<div class="notice"><p>Some templates are not active yet. ${has("high_admin") ? "Activate them to enable submissions." : "Contact a SLIOps administrator to activate them."}</p>${has("high_admin") ? primary("Activate recovered forms", "safety-activate-recovered") : ""}</div>` : ""}
    <div class="tiles">${cards}</div></section>`;
}
export function safetyManagement() {
  const mine = by("safety_form").filter((r) => r.owner === state.me.email || r.audience.includes(state.me.email));
  return `<details class="section card"><summary><h2 class="inline-title">My safety forms</h2> · ${mine.length}</summary>${mine.map((r) => `<div class="listrow"><span class="grow">${esc(r.title)} · ${esc(r.state.replaceAll("_", " "))}</span>${button("Open", "open", r.id)}</div>`).join("") || empty("No safety forms yet.")}</details>
    ${has("high_admin") ? `<details class="section card"><summary>Manage safety forms</summary><div class="row">${primary("Review recovered forms", "safety-import-recovered")}${button("Review definitions", "safety-definitions")}${button("Import form definition", "safety-import")}</div></details>` : ""}`;
}

export function showSafetyRecord(record) {
  const payload = record.payload;
  const roleLabel = (role) => [...(payload.definition?.signatures || []), ...(payload.definition?.approvals || [])].find((item) => item.role === role)?.label || role;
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
    record.state === "pending_signatures" && mySign ? primary("Sign as " + roleLabel(mySign[0]), "safety-sign", record.id + "|" + mySign[0]) : "",
    record.state === "pending_approval" && myApproval
      ? primary("Review as " + roleLabel(myApproval[0]), "safety-decide", record.id + "|" + myApproval[0])
      : "",
    ["approved", "returned"].includes(record.state) && (mine || has("high_admin"))
      ? button("Amend", "safety-amend", record.id)
      : "",
    payload.form_key === "swp" && record.state === "approved"
      ? button("Record permit use", "safety-use", record.id)
      : "",
    record.state !== "archived" && (mine || has("high_admin")) ? button("Archive", "safety-archive", record.id) : "",
    record.state === "approved" ? primary("Download completed PDF", "export-pdf", record.id) : button("Export current revision (not final)", "export-pdf", record.id),
    button("History", "history", record.id),
  ].join("");
  modal(
    record.title.replace(/\s*\(recovered draft\)$/i, ""),
    `<p>Prepared by ${esc(payload.prepared_by?.name || name(record.owner))}</p><p>${badge(record.state)} ${esc(payload.form_key)} · schema v${esc(payload.schema_version)} · approval ${esc(
      payload.approval_reference || "—",
    )}</p>${sectionsHtml(payload)}<h3>Signatures</h3>${Object.entries(payload.signers || {})
      .map(([role, email]) => {
        const signed = payload.signed?.[role];
        return `<p>${esc(roleLabel(role))}: ${esc(name(email))}${signed ? ` · signed ${esc(fmt(signed.at))} · ${esc(signed.method)}` : " · pending"}</p>`;
      })
      .join("")}<h3>Approvals</h3>${
      Object.entries(payload.approvers || {})
        .map(([role, email]) => {
          const decision = payload.decisions?.[role];
          return `<p>${esc(roleLabel(role))}: ${esc(name(email))}${decision ? ` · ${esc(decision.decision)} ${esc(fmt(decision.at))}` : " · pending"}</p>`;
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
  $("#safety-editor").dispatchEvent(new Event("input"));
}

export function removeSafetyLine(event) {
  const row = event.target.closest("[data-line]");
  const host = row?.parentElement;
  if (!row || !host) return;
  if (host.childElementCount === 1)
    row.querySelectorAll("input,textarea,select").forEach((el) => {
      el.value = "";
    });
  else row.remove();
  $("#safety-editor").dispatchEvent(new Event("input"));
}
