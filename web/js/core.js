// Core services: application state, API client, record loading and Central-time helpers.
export const $ = (s, root = document) => root.querySelector(s);
export const esc = (x) =>
  String(x ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

export const TZ = "America/Chicago";

export const state = {
  me: null,
  cat: null,
  records: [],
  notifications: [],
  notices: [],
  sopAcks: [],
  adminUsers: [],
  handoverAcks: [],
  page: "Home",
  tab: "Overview",
  day: null, // Calendar anchor, Central date "YYYY-MM-DD".
  view: "Week",
  filters: {},
  busy: false,
  version: null, // Last /sync version this workspace rendered.
  stale: false, // Server changed while a dialog was open.
  workspaceTruncated: false,
  workspaceLoaded: 0,
};

// ------------------------------------------------------------------ roles
export const has = (...roles) => roles.some((r) => state.me?.roles.includes(r));
export const ops = () => has("operator", "supervisor", "admin", "high_admin");
export const manage = () => has("supervisor", "admin", "high_admin");
export const admin = () => has("admin", "high_admin");

// ------------------------------------------------------------------ Central time
// Every date shown or entered in SLIOps is Central time, whatever the browser's zone.
const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
function centralParts(date) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second };
}
const pad = (n) => String(n).padStart(2, "0");
const offsetMinutes = (date) => {
  const p = centralParts(date);
  return (Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(date.getTime() / 1000) * 1000) / 60000;
};

/** Format an instant for display in Central time. */
export const fmt = (x) =>
  x ? new Date(x).toLocaleString("en-US", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }) + " CT" : "—";

/** Instant -> value for <input type="datetime-local">, in Central wall time. */
export function toCentralInput(x = new Date()) {
  const p = centralParts(new Date(x));
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.min)}`;
}

/** Central wall time "YYYY-MM-DDTHH:mm" -> ISO instant (handles DST transitions). */
export function fromCentralInput(value) {
  if (!value) return null;
  const [date, time = "00:00"] = value.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const [h, min] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, h, min);
  const offsets = new Set([-24, 0, 24].map((hours) => offsetMinutes(new Date(wall + hours * 3600000))));
  const candidates = [...offsets]
    .map((offset) => new Date(wall - offset * 60000))
    .filter((x) => toCentralInput(x) === value.slice(0, 16));
  if (candidates.length !== 1)
    throw new Error("Select a Central time that is not ambiguous or skipped by daylight saving time.");
  return candidates[0].toISOString();
}

/** Today's date in Central, "YYYY-MM-DD". */
export const centralToday = () => toCentralInput().slice(0, 10);
export const centralDate = (x) => toCentralInput(x).slice(0, 10);
export function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
export const weekday = (day) => (new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7; // Monday = 0

// ------------------------------------------------------------------ API
export const newKey = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export class ApiError extends Error {
  constructor(message, status, reference) {
    super(message);
    this.status = status;
    this.reference = reference;
  }
}

export async function api(path, method = "GET", body, { key } = {}) {
  let res;
  try {
    res = await fetch("/api" + path, {
      method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-SLIOps-Request": "1",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(
      "Cannot reach SLIOps. The save outcome is unknown. Reconnect and check the record before retrying.",
      0,
    );
  }
  if (!res.ok) {
    let detail, reference;
    try {
      ({ detail, reference } = await res.json());
    } catch {
      // Non-JSON error body (e.g. a proxy page): fall back to the status-based message below.
    }
    const message =
      typeof detail === "string"
        ? detail
        : res.status === 409
          ? "Someone else changed this record. Reload it and retry."
          : "Request failed";
    throw new ApiError(message, res.status, reference);
  }
  return res;
}
export const get = async (p) => (await api(p)).json();
export const post = async (p, b, opts) => (await api(p, "POST", b, opts)).json();
export const put = async (p, b, opts) => (await api(p, "PUT", b, opts)).json();

/** Load permission-filtered workspace records with a hard page budget (never unbounded). */
export async function loadRecords(maxPages = 20) {
  const out = [];
  let cursor = "";
  let truncated = false;
  for (let i = 0; i < maxPages; i++) {
    const page = await get(`/records?limit=200${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
    out.push(...page.items);
    if (!page.next_cursor) {
      truncated = false;
      break;
    }
    cursor = page.next_cursor;
    truncated = i === maxPages - 1;
  }
  state.workspaceTruncated = truncated;
  state.workspaceLoaded = out.length;
  return out;
}

export async function refresh() {
  [state.cat, state.records, state.notices, state.notifications, state.sopAcks, state.version] = await Promise.all([
    get("/catalog"),
    loadRecords(),
    get("/notices"),
    get("/notifications"),
    get("/sop-acknowledgements"),
    get("/sync").then((s) => s.version),
  ]);
  state.adminUsers = has("high_admin") ? await get("/admin/users") : [];
  state.handoverAcks = ops() && !state.notices.length ? await get("/operations/handover-acks") : [];
  state.stale = false;
}

/** Replace one record in local state after a write. */
export function upsert(r) {
  state.records = [r, ...state.records.filter((x) => x.id !== r.id)];
  return r;
}

// ------------------------------------------------------------------ lookups
export const rec = (id) => state.records.find((x) => x.id === id);
export const by = (k) => state.records.filter((r) => r.kind === k);
export const name = (e) => state.cat?.users.find((x) => x.email === e)?.name || e;
export const locName = (id) => state.cat?.locations.find((x) => x.id === id)?.name || id;
export const people = (role) =>
  state.cat.users
    .filter((u) => !role || u.assignable_as.includes(role))
    .map((u) => {
      const roles = [...(u.assignable_as || []), ...(u.roles || [])];
      return {
        value: u.email,
        label: `${u.name} · ${u.email}`,
        search: `${u.name} ${u.email} ${roles.join(" ")}`.toLowerCase(),
      };
    });
export const locations = () =>
  state.cat.locations.map((x) => ({ value: x.id, label: x.name, search: `${x.name} ${x.id}`.toLowerCase() }));
export function controlSites() {
  if (manage()) return locations();
  const now = new Date().toISOString();
  const assigned = new Set(by("shift").filter((s) => s.state === "published" && s.payload.end > now)
    .flatMap((s) => s.payload.assignments.filter((a) => a.email === state.me.email).flatMap((a) => a.locations)));
  return locations().filter((l) => assigned.has(l.value));
}
export const canReopen = () => state.cat?.policy.reopen_roles.some((r) => state.me.roles.includes(r));
export const unread = () => state.notifications.filter((n) => !n.read_at).length;
