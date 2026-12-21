// Canonical hash routes keep the server root and AuthBridge callback unchanged.
const pages = {
  Home: "home", "My Work": "my-work", Requests: "requests", Forms: "forms", Documents: "documents",
  "Records & Archive": "records", "Control Room": "operations/control-room", Schedule: "operations/schedule",
  "Job Board": "operations/job-board", "Data & Reports": "reports", "Start Center": "start-center", Administration: "administration",
};
export function allowedPage(page, roles = []) {
  if (!Object.hasOwn(pages, page)) return false;
  if (page === "Administration") return roles.some((r) => ["admin", "high_admin"].includes(r));
  if (["Control Room", "Schedule"].includes(page)) return roles.some((r) => ["operator", "supervisor", "admin", "high_admin"].includes(r));
  return true;
}
export function allowedTabs(page, roles = []) {
  if (page === "Forms") return ["Available forms", "My drafts", "My submissions"];
  if (page === "Administration") return ["Users & Roles", "Locations", ...(roles.includes("high_admin") ? ["Audit Explorer"] : [])];
  if (page === "Control Room") return ["Overview", "Shift Log", "Working Board", "Notes & MOC", "Handovers", "Tasks", "SOPs", "Ops Calendar", ...(roles.some((r) => ["supervisor", "admin", "high_admin"].includes(r)) ? ["Supervisor"] : []), "Reports"];
  return ["Overview"];
}
export function routeFor(page, tab) {
  const path = pages[page] || pages.Home;
  return `#/${path}${tab && tab !== "Overview" ? "?" + new URLSearchParams({ tab }) : ""}`;
}
export function readRoute(hash, roles = []) {
  const [path, query = ""] = String(hash).replace(/^#\//, "").split("?", 2);
  const requested = Object.keys(pages).find((p) => pages[p] === path) || "Home";
  const page = allowedPage(requested, roles) ? requested : "Home";
  const tabs = allowedTabs(page, roles);
  const requestedTab = new URLSearchParams(query).get("tab");
  const tab = page === "Control Room" && requestedTab === "ACT" ? "Notes & MOC" : requestedTab;
  return { page, tab: tabs.includes(tab) ? tab : tabs[0] };
}
export function writeRoute(state, replace = false) {
  const hash = routeFor(state.page, state.tab);
  if (location.hash === hash) return;
  history[replace ? "replaceState" : "pushState"](null, "", hash);
}
