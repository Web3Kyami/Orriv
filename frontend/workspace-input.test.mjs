import test from "node:test";
import assert from "node:assert/strict";
import { validateWorkspaceName } from "./workspace-input.ts";

test("workspace name requires non-whitespace text", () => {
  assert.deepEqual(validateWorkspaceName(""), { ok: false, reason: "required" });
  assert.deepEqual(validateWorkspaceName(" \t\n "), { ok: false, reason: "required" });
});

test("workspace name trims surrounding whitespace without changing its text", () => {
  assert.deepEqual(validateWorkspaceName("  Northstar Ops  "), {
    ok: true,
    name: "Northstar Ops",
  });
});

test("workspace names accept Unicode and do not impose an undocumented length limit", () => {
  const name = `${"長い名前".repeat(30)} 🛰️`;
  assert.deepEqual(validateWorkspaceName(name), { ok: true, name });
});
