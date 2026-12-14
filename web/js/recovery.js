// Short-lived per-tab buffer for interrupted entries. Real drafts and approvals remain server-owned.
import { state, esc, rec, ops, manage, has } from "./core.js";
import { button, card } from "./components.js";

const scope = "sliops:pending:";
const key = () => scope + state.me.email;
const maxAge = 8 * 3600 * 1000;
const matches = (d) => {
  if (!d || Date.now() - d.at > maxAge) return false;
  if (d.id && !rec(d.id)) return false;
  if (d.kind === "document") return has("legal", "admin", "high_admin");
  if (d.kind === "vendor-setup" || d.kind === "form" || d.kind === "safety" || d.kind === "request") return true;
  if (!ops() || state.notices.length) return false;
  return !["shift", "sop"].includes(d.kind) || manage();
};
export function clearBuffers(all = false) {
  try {
    for (const k of Object.keys(sessionStorage))
      if (k.startsWith(scope) && (all || k !== key())) sessionStorage.removeItem(k);
  } catch {
    /* blocked storage */
  }
}
function read() {
  try {
    return JSON.parse(sessionStorage.getItem(key()) || "{}");
  } catch {
    return {};
  }
}
export function pendingCopies() {
  return Object.values(read())
    .filter(matches)
    .sort((a, b) => b.at - a.at);
}
export function forget(token) {
  const data = read();
  delete data[token];
  try {
    sessionStorage.setItem(key(), JSON.stringify(data));
  } catch {
    /* storage disabled */
  }
}
export function stash(f, kind, title, values, meta = {}) {
  const data = read(),
    token = f.dataset.key;
  for (const [k, d] of Object.entries(data)) if (Date.now() - d.at > maxAge) delete data[k];
  data[token] = { kind, title, values, meta, token, id: f.dataset.id, revision: f.dataset.revision, at: Date.now() };
  try {
    sessionStorage.setItem(key(), JSON.stringify(data));
    f.unprotected = false;
    if (!f.autosaver && f.querySelector(".autosave")) f.querySelector(".autosave").textContent = "Saved in this tab";
  } catch {
    f.unprotected = true;
    const node = f.querySelector(".autosave");
    if (node) node.textContent = "This browser cannot keep a recovery copy. Save before leaving.";
  }
}
export function recoveryPanel() {
  const items = pendingCopies();
  return items.length
    ? card(
        "Continue in this tab",
        items
          .map(
            (
              d,
            ) => `<div class="listrow"><div class="grow"><b>${esc(d.title)}</b><p>Unsynced copy · Sign-out or closing this tab clears it.</p></div>
  ${button("Resume", "recover", d.token)}${button("Discard copy", "discard-copy", d.token)}</div>`,
          )
          .join(""),
      )
    : "";
}
// Rebuild controls from trusted schemas, never from saved HTML. Exclude approvals, identity and signatures.
function fields(f) {
  return [...f.querySelectorAll("input,textarea,select")].filter(
    (el) =>
      !["file", "hidden", "password"].includes(el.type) &&
      !["sign_now", "confirm_all_operators"].includes(el.name) &&
      !el.hasAttribute("data-ignore"),
  );
}
export function snapshot(f) {
  const data = {};
  for (const el of fields(f)) {
    const k = el.name || el.dataset.field || el.dataset.key || el.dataset.role;
    if (!k) continue;
    (data[k] ??= []).push(
      el.multiple
        ? [...el.selectedOptions].map((x) => x.value)
        : ["checkbox", "radio"].includes(el.type)
          ? el.checked
            ? el.value
            : null
          : el.value,
    );
  }
  return data;
}
export function restore(f, d) {
  f.dataset.key = d.token;
  const indices = {};
  for (const el of fields(f)) {
    const k = el.name || el.dataset.field || el.dataset.key || el.dataset.role;
    if (!k) continue;
    const i = indices[k] || 0;
    indices[k] = i + 1;
    if (el.type === "checkbox" && el.closest("[data-multipicker]")) {
      el.checked = d.values[k]?.includes(el.value) || false;
      continue;
    }
    const v = d.values[k]?.[i];
    if (v === undefined) continue;
    if (el.multiple) for (const opt of el.options) opt.selected = v.includes(opt.value);
    else if (["checkbox", "radio"].includes(el.type)) el.checked = el.value === v;
    else if (el.name === "asset_id") el.dataset.selected = v;
    else el.value = v;
  }
  for (const box of f.querySelectorAll("[data-multipicker]")) {
    box.dispatchEvent(new Event("mp:refresh"));
  }
  f.dispatchEvent(new Event("change", { bubbles: true }));
}
