import test from "node:test";
import assert from "node:assert/strict";
import { workspaceScreen } from "../app/workspace-types.ts";

test("the root opens a blank chat unless the knowledge catalog is explicit", () => {
  assert.equal(workspaceScreen(new URLSearchParams()), "chat");
  assert.equal(workspaceScreen(new URLSearchParams("chat=1")), "chat");
  assert.equal(workspaceScreen(new URLSearchParams("catalog=1")), "catalog");
  assert.equal(workspaceScreen(new URLSearchParams("library=kb-1")), "knowledge");
});

test("an explicit chat entry takes precedence over the legacy library route", () => {
  assert.equal(workspaceScreen(new URLSearchParams("chat=1&library=kb-1")), "chat");
  assert.equal(workspaceScreen(new URLSearchParams("library=kb-1&view=retrieval")), "knowledge");
});

test("an empty library query keeps the knowledge catalog reachable", () => {
  assert.equal(workspaceScreen(new URLSearchParams("library=")), "catalog");
});
