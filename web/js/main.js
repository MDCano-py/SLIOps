// Entry point: boot, global controls and live workspace synchronization.
import { $, esc, state, get, post, refresh } from "./core.js";
import { card, modal, mutate, showError, notificationRows, alert, info, button } from "./components.js";
import { render, nav, notices, inlineNotices } from "./views.js";
import { handle } from "./actions.js";

import { clearBuffers } from "./recovery.js";
import { flushLog } from "./forms.js";
const SYNC_MS = 10000;

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  e.preventDefault();
  post("/activity", {
    action: "control_click",
    target: (b.dataset.act + ":" + (b.dataset.id || "")).slice(0, 100),
  }).catch(() => {});
  if (["go", "tab", "apply-updates", "recover", "edit"].includes(b.dataset.act)) {
    try {
      await flushLog();
    } catch (err) {
      showError(err);
      return;
    }
  }
  if (b.dataset.act === "apply-updates") {
    const editor = $("#request-form") || $("#safety-editor");
    if (editor) {
      try {
        await editor.autosaver?.flush();
        info("Your editor remains open. Return to Forms to refresh the list.");
      } catch (err) {
        showError(err);
      }
      return;
    }
    return applyUpdates();
  }
  handle(b.dataset.act, b.dataset.id || "", e);
});

// Escape on the dialog goes through close() so pending autosaves are flushed first.
$("#modal").addEventListener("cancel", (e) => {
  e.preventDefault();
  handle("close", "");
});

$("#theme").onchange = async (e) => {
  const old = state.me.theme,
    t = e.target.value;
  try {
    await post("/preferences", { theme: t });
    state.me.theme = t;
    document.documentElement.dataset.theme = t;
  } catch (err) {
    e.target.value = old;
    showError(err);
  }
};
$("#bell").onclick = () => modal("Notifications", notificationRows());
$("#logout").onclick = () =>
  mutate(async () => {
    await flushLog();
    for (const editor of document.querySelectorAll("#request-form, #safety-editor, [data-section]")) {
      await editor.autosaver?.flush();
    }
    if ($("#request-photos")?.files?.length)
      throw new Error("Upload selected photographs or clear them before signing out.");
    const result = await post("/logout", {});
    clearBuffers(true);
    location.href = result.redirect;
  });

window.addEventListener("beforeunload", (e) => {
  if (
    $("#request-photos")?.files?.length ||
    [...document.querySelectorAll("form.entry, [data-section], #safety-editor, #doc-form, #generic")].some(
      (f) => f.autosaver?.pending || f.unprotected,
    )
  )
    e.preventDefault();
});

async function applyUpdates() {
  await refresh();
  render();
  info("");
}

/** Poll for changes; refresh the workspace when the server's data moved on. */
async function sync() {
  try {
    const s = await get("/sync");
    const noticeKey = state.notices.map((n) => n.id + "|" + n.revision).join(",");
    const changed =
      s.version !== state.version ||
      s.unread !== state.notifications.filter((n) => !n.read_at).length ||
      s.notices !== state.notices.length;
    if (!changed) return;
    if (
      $("#modal").open ||
      state.requestWorkspace ||
      state.safetyWorkspace ||
      state.busy ||
      $("#content form.entry")?.autosaver?.pending ||
      $("#content form.entry")?.contains(document.activeElement)
    ) {
      // Never re-render under someone who is typing; offer the refresh instead.
      [state.notices, state.notifications] = await Promise.all([get("/notices"), get("/notifications")]);
      nav();
      if (!state.stale) info(`The workspace has new activity. ${button("Refresh now", "apply-updates")}`);
      state.stale = true;
    } else {
      await refresh();
      render();
    }
    const newNotices = state.notices.map((n) => n.id + "|" + n.revision).join(",");
    if (state.notices.length && newNotices !== noticeKey) {
      if (!$("#modal").open) notices();
      else inlineNotices();
    }
  } catch (e) {
    alert(
      e.status === 401 ? "Your session ended. Reload to sign in again." : "Connection to SLIOps interrupted. Retrying…",
    );
  }
}

async function boot() {
  try {
    state.me = await get("/me");
    clearBuffers();
    $("#theme").value = state.me.theme;
    document.documentElement.dataset.theme = state.me.theme;
    await refresh();
    render();
    if (state.notices.length) notices();
    setInterval(sync, SYNC_MS);
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && sync());
  } catch (e) {
    $("#content").innerHTML = card(
      "Access SLIOps",
      `<p>${esc(e.message)}</p>${e.status === 401 ? '<a class="paperlink" href="/auth/login">Sign in with AuthBridge</a>' : ""}`,
    );
    for (const id of ["#theme", "#bell", "#logout"]) $(id).disabled = true;
  }
}

boot();
