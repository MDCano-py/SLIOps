import test from "node:test";
import assert from "node:assert/strict";
import { allowedPage, readRoute, routeFor } from "../web/js/routes.js";

test("control room route and tab round trip", () => {
  const hash = routeFor("Control Room", "Notes & MOC");
  assert.deepEqual(readRoute(hash, ["operator"]), { page: "Control Room", tab: "Notes & MOC" });
});
test("unauthorized routes and tabs fall back", () => {
  assert.deepEqual(readRoute("#/administration?tab=Audit+Explorer", ["employee"]), { page: "Home", tab: "Overview" });
  assert.deepEqual(readRoute("#/operations/control-room?tab=Supervisor", ["operator"]), { page: "Control Room", tab: "Overview" });
  assert.equal(allowedPage("constructor", ["high_admin"]), false);
});
test("forms have valid default and deep link", () => {
  assert.deepEqual(readRoute("#/forms", ["employee"]), { page: "Forms", tab: "Available forms" });
  assert.deepEqual(readRoute(routeFor("Forms", "My submissions"), ["employee"]), { page: "Forms", tab: "My submissions" });
});
