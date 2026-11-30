import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { preferredEntryPick } from "../web/entry-overrides.ts";

test("current-pick overrides expire when the planner advances to a new week", () => {
  const sheet = { week: 3, team: "KC" };
  assert.equal(preferredEntryPick(3, sheet, undefined), "KC");
  assert.equal(preferredEntryPick(3, sheet, { week: 3, team: "BUF" }), "BUF");
  assert.equal(preferredEntryPick(3, sheet, { week: 3, team: null }), null);
  assert.equal(preferredEntryPick(4, sheet, { week: 3, team: "BUF" }), null);
});
