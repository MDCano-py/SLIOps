// Vertical workflow editor. Published templates are immutable; decisions use forward branches.
import { $, esc, get, people, post, refresh, newKey, state } from "./core.js";
import { area, field, opt, modal, mutate, close, toast, showError } from "./components.js";
import { render } from "./views.js";

const roles = [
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
const POLICIES = {
  first_responder: "First qualified responder",
  designated: "Designated individual",
  all_approvers: "All required approvers",
};
const holderCache = new Map();

export function workflowEditor(record = null) {
  let steps = record?.payload.steps.map((x) => ({ ...x })) || [
    { label: "", kind: "task", mode: "user", assignee: "", next: null },
  ];
  let title = record?.title || "",
    description = record?.payload.description || "";
  let fields = record?.payload.fields?.map((f) => ({ ...f })) || [];
  const key = newKey();
  modal(
    "Workflow builder",
    `<form id="workflow-editor" class="stack"><div class="fieldgrid">${field("Workflow name", "wf-title", title, "text", true)}
      ${area("Description", "wf-desc", description)}</div>
      <p class="hint">Internal business requests only. Add ordered task or Yes/No cards, assign an enrolled employee or role, and select a later step or finish. Published definitions cannot be changed; retire and replace to publish a new definition.</p>
      <h3>Request fields</h3><p class="hint">Optional structured input fields for this internal request.</p>
      <div id="workflow-fields" class="stack"></div><div><button type="button" id="wf-field-add">Add request field</button>
      </div><h3>Workflow steps</h3><div id="workflow-steps" class="stack"></div><div class="btnrow">
      <button type="button" id="wf-add">Add step</button><button type="submit" value="draft">Save draft</button>
      <button type="submit" value="publish" class="primary">Publish</button></div>
      </form>`,
  );
  const root = $("#workflow-steps"),
    fieldRoot = $("#workflow-fields");
  function drawFields() {
    fieldRoot.innerHTML = fields
      .map(
        (f, i) =>
          `<section class="card fieldgrid" data-request-field="${i}"><div><label>Field label</label>
            <input data-key="label" required maxlength="120" value="${esc(f.label)}">
            </div><div><label>Field type</label><select data-key="kind">${opt(
              [
                { value: "text", label: "Short text" },
                { value: "long", label: "Long text" },
                { value: "number", label: "Number" },
                { value: "date", label: "Date" },
                { value: "yes_no", label: "Yes / No" },
              ],
              f.kind,
            )}</select></div><div><label><input data-key="required" type="checkbox" ${f.required ? "checked" : ""}> Required</label>
            </div><button type="button" data-remove-field="${i}">Remove field</button>
            </section>`,
      )
      .join("");
  }
  function readFields() {
    return [...fieldRoot.querySelectorAll("[data-request-field]")].map((el) => ({
      label: el.querySelector("[data-key=label]").value,
      kind: el.querySelector("[data-key=kind]").value,
      required: el.querySelector("[data-key=required]").checked,
    }));
  }
  $("#wf-field-add").onclick = () => {
    fields = readFields();
    if (fields.length < 30) fields.push({ label: "", kind: "text", required: true });
    drawFields();
  };
  fieldRoot.addEventListener("click", (e) => {
    const b = e.target.closest("[data-remove-field]");
    if (!b) return;
    fields = readFields();
    fields.splice(Number(b.dataset.removeField), 1);
    drawFields();
  });
  drawFields();
  function branch(i, label, k, val) {
    const targets = [
      { value: "end", label: "Finish workflow" },
      ...steps.slice(i + 1).map((_, n) => ({ value: String(i + n + 1), label: `Step ${i + n + 2}` })),
    ];
    return `<div><label>${label}</label><select data-field="${k}">${opt(targets, val === null || val === undefined ? "end" : String(val))}</select>
      </div>`;
  }
  function draw() {
    root.innerHTML = steps
      .map(
        (s, i) =>
          `<section class="card fieldgrid" data-step="${i}"><h3 class="wide">${i + 1}. Step</h3>
            <div><label>Step name</label><input data-field="label" value="${esc(s.label)}" required maxlength="160">
            </div><div><label>Type</label><select data-field="kind">${opt(
              [
                { value: "task", label: "Task" },
                { value: "decision", label: "Yes / No decision" },
              ],
              s.kind,
            )}</select></div><div><label>Assignment type</label><select data-field="mode">${opt(["user", "role"], s.mode)}</select>
            </div><div><label>Assignee</label><select required data-field="assignee">
            <option value="">Select…</option>${opt(s.mode === "user" ? people() : roles, s.assignee)}</select>
            </div><div><label>Escalate after minutes (optional)</label><input type="number" min="15" max="43200" data-field="escalation_minutes" value="${esc(s.escalation_minutes || "")}"></div>${s.mode === "role" ? rolePolicyFields(s) : ""}${s.kind === "decision" ? branch(i, "Yes →", "yes", s.yes) + branch(i, "No →", "no", s.no) : branch(i, "Then →", "next", s.next)}
              ${i === steps.length - 1 && i > 0 ? '<button type="button" data-remove-last>Remove last step</button>' : ""}</section>`,
      )
      .join("");
  }
  // Role-assigned steps: how the role is resolved, and the designated person when chosen.
  function rolePolicyFields(s) {
    const policy = s.role_policy || state.cat.policy.workflow_role_policy;
    const choices = Object.entries(POLICIES).map(([value, label]) => ({ value, label }));
    const holders = holderCache.get(s.assignee) || [];
    const designee =
      policy === "designated"
        ? `<div><label>Designated person</label><select required data-field="designee">
            <option value="">${s.assignee ? (holderCache.has(s.assignee) ? "Select…" : "Loading…") : "Choose a role first"}</option>
            ${opt(
              holders.map((h) => ({ value: h.email, label: `${h.name} · ${h.email}` })),
              s.designee || "",
            )}</select></div>`
        : "";
    return `<div><label>Role assignment</label><select data-field="role_policy">${opt(choices, policy)}</select></div>${designee}`;
  }
  async function loadHolders(role) {
    if (!role || holderCache.has(role)) return;
    holderCache.set(role, await get("/workflows/role-holders?role=" + encodeURIComponent(role)));
    steps = read();
    draw();
  }
  function read() {
    return [...root.querySelectorAll("[data-step]")].map((el) =>
      Object.fromEntries(
        [...el.querySelectorAll("[data-field]")].map((x) => [
          x.dataset.field,
          ["next", "yes", "no"].includes(x.dataset.field)
            ? x.value === "end"
              ? null
              : Number(x.value)
            : x.dataset.field === "escalation_minutes"
              ? x.value
                ? Number(x.value)
                : null
              : x.value,
        ]),
      ),
    );
  }
  root.addEventListener("change", (e) => {
    if (!["kind", "mode", "assignee", "role_policy"].includes(e.target.dataset.field)) return;
    const i = Number(e.target.closest("[data-step]").dataset.step);
    const prior = steps[i];
    steps = read();
    if (prior.mode !== steps[i].mode) steps[i].assignee = "";
    if (prior.assignee !== steps[i].assignee) steps[i].designee = "";
    if (steps[i].mode === "role" && (steps[i].role_policy || "") === "designated")
      loadHolders(steps[i].assignee).catch(showError);
    if (prior.kind !== steps[i].kind) {
      const next = i + 1 < steps.length ? i + 1 : null;
      Object.assign(steps[i], { next, yes: next, no: null });
    }
    draw();
  });
  root.addEventListener("click", (e) => {
    if (!e.target.closest("[data-remove-last]")) return;
    steps = read();
    const deleted = steps.length - 1;
    steps.pop();
    for (const s of steps) for (const k of ["next", "yes", "no"]) if (s[k] === deleted) s[k] = null;
    draw();
  });
  $("#wf-add").onclick = () => {
    if (steps.length >= 30) return;
    steps = read();
    const i = steps.length - 1;
    if (steps[i].kind === "task") steps[i].next = i + 1;
    else steps[i].yes = i + 1;
    steps.push({ label: "", kind: "task", mode: "user", assignee: "", next: null });
    draw();
  };
  $("#workflow-editor").onsubmit = (e) => {
    e.preventDefault();
    const publish = e.submitter.value === "publish";
    steps = read();
    mutate(async () => {
      await post(
        "/workflows/templates",
        {
          title: $("#wf-title").value,
          description: $("#wf-desc").value,
          steps,
          fields: readFields(),
          publish,
          ...(record ? { id: record.id, revision: record.revision } : {}),
        },
        { key },
      );
      await close();
      await refresh();
      render();
      toast(publish ? "Workflow published" : "Draft saved");
    });
  };
  draw();
  for (const s of steps)
    if (s.mode === "role" && (s.role_policy || state.cat.policy.workflow_role_policy) === "designated")
      loadHolders(s.assignee).catch(showError);
}
