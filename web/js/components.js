// Reusable UI components. Each returns HTML (escaped) or manages one piece of shared UI.
import { $, esc, state, name, fmt } from "./core.js";

// ------------------------------------------------------------------ primitives
export const button = (label, action, id = "", extra = "") =>
  `<button type="button" data-act="${esc(action)}" data-id="${esc(id)}" ${extra}>${esc(label)}</button>`;
export const primary = (label, action, id = "") => button(label, action, id, 'class="primary"');
export const card = (title, body) => `<div class="card stack"><h2>${esc(title)}</h2>${body}</div>`;
export const head = (t, s, act = "") => `<div class="head"><div><h1>${esc(t)}</h1>
  <p>${esc(s)}</p></div>${act}</div>`;
export const empty = (t) => `<div class="empty">${esc(t)}</div>`;
export const badge = (x, tone = "") => `<span class="badge ${esc(tone)}">${esc(x)}</span>`;
export const opt = (a, v = "") =>
  a
    .map(
      (x) =>
        `<option value="${esc(x.value ?? x)}" ${(x.value ?? x) === v ? "selected" : ""}>${esc(x.label ?? x)}</option>`,
    )
    .join("");
export const table = (headers, rows) =>
  `<div class="tablewrap"><table><thead><tr>${headers.map((x) => `<th>${esc(x)}</th>`).join("")}</tr>
    </thead>
    <tbody>${rows.map((row) => `<tr>${row.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody>
      </table></div>`;
export const tabs = (items) =>
  `<div class="tabs" role="tablist">${items.map((t) => button(t, "tab", t, `role="tab" class="${state.tab === t ? "active" : ""}"`)).join("")}</div>`;

// ------------------------------------------------------------------ form fields
export const field = (label, key, value = "", type = "text", required = false, hint = "") =>
  `<div><label for="${esc(key)}">${esc(label)}${required ? ' <span class="req">*</span>' : ""}</label>
    <input id="${esc(key)}" name="${esc(key)}" type="${type}" ${type === "number" ? 'step="any"' : ""} value="${esc(value)}" ${required ? "required" : ""}>${hint ? `<p class="hint">${esc(hint)}</p>` : ""}</div>`;
export const area = (label, key, value = "", required = false) =>
  `<div class="wide"><label for="${esc(key)}">${esc(label)}${required ? ' <span class="req">*</span>' : ""}</label>
    <textarea id="${esc(key)}" name="${esc(key)}" ${required ? "required" : ""}>${esc(value)}</textarea>
    </div>`;
/** Single select (required unless optional). Prefer multiPicker for multiple people/locations. */
export const select = (label, key, values, v = "", { multiple = false, optional = false, placeholder } = {}) => {
  if (multiple) return multiPicker(label, key, values, v || []);
  return `<div><label for="${esc(key)}">${esc(label)}</label><select id="${esc(key)}" name="${esc(key)}" ${optional ? "" : "required"}><option value="">${esc(placeholder ?? (optional ? "Any" : "Select…"))}</option>${opt(values, v)}</select></div>`;
};

/**
 * Accessible searchable multi-select: ordinary click/tap, checkboxes, chips, count, select-all/clear.
 * Values post as repeated checkbox names so FormData.getAll and draft recovery keep working.
 */
export function multiPicker(label, key, values, selected = [], { selectAll = true } = {}) {
  const chosen = new Set(selected || []);
  const items = values.map((x) => {
    const value = x.value ?? x;
    const text = x.label ?? String(x);
    const search = String(x.search || `${text} ${value}`).toLowerCase();
    return { value, text, search };
  });
  const chips = items
    .filter((x) => chosen.has(x.value))
    .map(
      (x) =>
        `<button type="button" class="mp-chip" data-mp-remove="${esc(x.value)}" aria-label="Remove ${esc(x.text)}">${esc(x.text)} <span aria-hidden="true">×</span></button>`,
    )
    .join("");
  const options =
    items
      .map(
        (x) =>
          `<label class="mp-option" data-search="${esc(x.search)}" role="option" aria-selected="${chosen.has(x.value)}"><input class="checkbox" type="checkbox" name="${esc(key)}" value="${esc(x.value)}" ${chosen.has(x.value) ? "checked" : ""}><span>${esc(x.text)}</span></label>`,
      )
      .join("") || `<p class="hint">Nothing available to select.</p>`;
  return `<div class="wide multipicker" data-multipicker data-key="${esc(key)}">
    <div class="mp-head"><span class="mp-label" id="${esc(key)}-label">${esc(label)}</span>
      <span class="mp-count" data-mp-count aria-live="polite">${chosen.size} selected</span>
      ${selectAll ? `<button type="button" class="link" data-mp-all>Select all</button><button type="button" class="link" data-mp-clear>Clear</button>` : ""}
    </div>
    <div class="mp-chips" data-mp-chips>${chips || `<span class="hint">None selected</span>`}</div>
    <input type="search" class="mp-search" data-mp-search placeholder="Search name, email or role" aria-labelledby="${esc(key)}-label" autocomplete="off">
    <div class="mp-list" role="listbox" aria-multiselectable="true" aria-labelledby="${esc(key)}-label">${options}</div>
  </div>`;
}

/** Wire search, chips, select-all and clear for every multipicker inside a root. */
export function bindMultiPickers(root = document) {
  for (const box of root.querySelectorAll("[data-multipicker]:not([data-mp-bound])")) {
    box.dataset.mpBound = "1";
    const key = box.dataset.key;
    const list = box.querySelector(".mp-list");
    const chips = box.querySelector("[data-mp-chips]");
    const count = box.querySelector("[data-mp-count]");
    const search = box.querySelector("[data-mp-search]");
    const paint = () => {
      const checked = [...box.querySelectorAll(`input[name="${CSS.escape(key)}"]:checked`)];
      count.textContent = `${checked.length} selected`;
      chips.innerHTML = checked.length
        ? checked
            .map((input) => {
              const label = input.closest("label")?.querySelector("span")?.textContent || input.value;
              return `<button type="button" class="mp-chip" data-mp-remove="${esc(input.value)}" aria-label="Remove ${esc(label)}">${esc(label)} <span aria-hidden="true">×</span></button>`;
            })
            .join("")
        : `<span class="hint">None selected</span>`;
      for (const opt of box.querySelectorAll(".mp-option")) {
        const on = opt.querySelector("input")?.checked;
        opt.setAttribute("aria-selected", on ? "true" : "false");
      }
    };
    box.addEventListener("change", (e) => {
      if (e.target.matches(`input[name="${CSS.escape(key)}"]`)) paint();
    });
    box.addEventListener("mp:refresh", paint);
    box.addEventListener("click", (e) => {
      const remove = e.target.closest("[data-mp-remove]");
      if (remove) {
        e.preventDefault();
        const input = box.querySelector(
          `input[name="${CSS.escape(key)}"][value="${CSS.escape(remove.dataset.mpRemove)}"]`,
        );
        if (input && !input.disabled) {
          input.checked = false;
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return;
      }
      if (e.target.closest("[data-mp-all]")) {
        e.preventDefault();
        for (const input of box.querySelectorAll(`input[name="${CSS.escape(key)}"]`)) {
          if (!input.disabled && input.closest(".mp-option")?.style.display !== "none") input.checked = true;
        }
        paint();
        box.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      if (e.target.closest("[data-mp-clear]")) {
        e.preventDefault();
        for (const input of box.querySelectorAll(`input[name="${CSS.escape(key)}"]`)) input.checked = false;
        paint();
        box.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    search?.addEventListener("input", () => {
      const q = search.value.trim().toLowerCase();
      for (const opt of list.querySelectorAll(".mp-option")) {
        opt.style.display = !q || (opt.dataset.search || "").includes(q) ? "" : "none";
      }
    });
    paint();
  }
}

// ------------------------------------------------------------------ record presentation
const STATE_LABEL = {
  draft: "Draft",
  submitted: "Active",
  published: "Published",
  pending_signatures: "Awaiting signatures",
  pending_approval: "Awaiting approval",
  approved: "Approved",
  returned: "Returned",
  expired: "Expired",
  archived: "Archived",
  closed: "Closed",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const stateBadge = (r) =>
  badge(r.kind === "form" && r.state === "submitted" ? "Submitted" : STATE_LABEL[r.state] || r.state, r.state);

export function recordTable(rs, extra = () => "", emptyText = "No records available.") {
  return rs.length
    ? table(
        ["Record", "Status", "Owner / updated", "Actions"],
        rs.map((r) => [
          esc(r.title) + `<br><span class="sub">${esc(r.kind.replaceAll("_", " "))} · revision ${r.revision}</span>`,
          stateBadge(r),
          esc(name(r.owner)) + "<br>" + esc(fmt(r.updated)),
          button("Open", "open", r.id) + extra(r),
        ]),
      )
    : empty(emptyText);
}

export function detail(v) {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.length ? `<ol>${v.map((x) => `<li>${detail(x)}</li>`).join("")}</ol>` : "—";
  if (typeof v === "object")
    return `<dl>${Object.entries(v)
      .filter(([k]) => !["original", "executed", "redacted"].includes(k))
      .map(([k, x]) => `<dt><b>${esc(k.replaceAll("_", " "))}</b></dt><dd>${detail(x)}</dd>`)
      .join("")}</dl>`;
  return esc(v);
}

export function notificationRows() {
  return state.notifications.length
    ? state.notifications
        .map(
          (n) =>
            `<div class="listrow ${n.read_at ? "" : "unread"}"><div class="grow"><b>${esc(n.message)}</b>
              <p>${esc(fmt(n.created))}</p></div>${button("Open", "open", n.record_id)}
                ${!n.read_at ? button("Mark read", "read", n.id) : badge("Read")}</div>`,
        )
        .join("")
    : empty("No notifications.");
}

// ------------------------------------------------------------------ feedback
export function alert(msg) {
  $("#alert").innerHTML = msg ? `<div class="error">${esc(msg)}</div>` : "";
}
export function info(msg) {
  $("#alert").innerHTML = msg ? `<div class="notice">${msg}</div>` : "";
}
export function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.setAttribute("role", "status");
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 3500);
}
export function showError(e) {
  const text = e.message + (e.reference ? ` (reference ${e.reference.slice(0, 8)})` : "");
  const box = $("#modalerror");
  if ($("#modal").open && box) box.innerHTML = `<div class="error">${esc(text)}</div>`;
  else alert(text);
}

// ------------------------------------------------------------------ dialog
const closeHooks = [];
export function modal(title, content) {
  $("#modalbody").innerHTML =
    `<div class="head"><h2>${esc(title)}</h2>${button("Close", "close")}</div><div id="modalerror" role="alert">
      </div>${content}`;
  if (!$("#modal").open) $("#modal").showModal();
  $("#modal").scrollTop = 0;
}
/** Run ``fn`` once when the dialog next closes (used to flush autosaves). */
export const onClose = (fn) => closeHooks.push(fn);
export async function close() {
  while (closeHooks.length) {
    try {
      await closeHooks[0]();
      closeHooks.shift();
    } catch (e) {
      showError(e);
      return; // Keep the dialog open so unsaved work is not lost.
    }
  }
  if ($("#modal").open) $("#modal").close();
}

/** Run one write at a time; reports errors in place. Returns true on success. */
export async function mutate(fn) {
  if (state.busy) return false;
  state.busy = true;
  document.body.classList.add("busy");
  try {
    await fn();
    return true;
  } catch (e) {
    showError(e);
    return false;
  } finally {
    state.busy = false;
    document.body.classList.remove("busy");
  }
}

// ------------------------------------------------------------------ autosave
/**
 * Debounced, queued autosave. Never drops an edit: if a save is in flight when the user
 * types, another save runs as soon as it finishes. ``flush()`` waits for everything.
 */
export class Autosaver {
  constructor(save, statusEl, delay = 1200) {
    this.save = save;
    this.statusEl = statusEl;
    this.delay = delay;
    this.timer = null;
    this.running = null;
    this.dirty = false;
    this.failed = false;
  }
  status(text, tone = "") {
    if (this.statusEl?.isConnected) this.statusEl.innerHTML = badge(text, tone);
  }
  touch() {
    this.dirty = true;
    this.status("Unsaved changes", "draft");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run().catch((e) => this.report(e)), this.delay);
  }
  /**
   * Background saves never raise unhandled errors. A network failure is shown in the status badge and
   * retried with the same idempotency key, so a save that committed before the connection dropped is
   * not duplicated. Conflicts and validation errors also go to the dialog's error area.
   */
  report(e) {
    if (e.status) showError(e);
  }
  async run() {
    clearTimeout(this.timer);
    if (this.running) return this.running;
    if (!this.dirty) return;
    this.running = (async () => {
      while (this.dirty) {
        this.dirty = false;
        this.status("Saving…");
        try {
          const result = await this.save();
          this.failed = false;
          if (result === false) {
            this.status("Saved in this tab · complete required fields to sync", "draft");
            continue;
          }
          this.status(
            "Saved " + new Date().toLocaleTimeString("en-US", { timeZone: "America/Chicago", timeStyle: "short" }),
            "published",
          );
        } catch (e) {
          this.dirty = true;
          this.failed = true;
          this.status(e.status === 409 ? "Changed elsewhere — reload" : "Not saved — will retry", "closed");
          if (e.status === 409 || e.status === 422 || e.status === 403) throw e;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.run().catch((e) => this.report(e)), 5000);
          throw e;
        }
      }
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }
  /** Save anything pending now; rejects if it cannot be saved. */
  async flush() {
    clearTimeout(this.timer);
    if (this.running) await this.running;
    if (this.dirty) await this.run();
  }
  get pending() {
    return this.dirty || !!this.running;
  }
}
