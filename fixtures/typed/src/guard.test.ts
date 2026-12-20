import { test } from "node:test";
import assert from "node:assert/strict";
import { hasName, inRange, label, ready } from "./guard.ts";

test("names", () => {
  assert.equal(hasName("abc"), true);
  assert.equal(hasName("ab"), false);
  assert.equal(hasName(undefined), false);
});

test("labels", () => {
  assert.equal(label("on"), "enabled");
  assert.equal(label("off"), "disabled");
});

test("ready", () => assert.equal(ready(), true));

// The boundary inRange(2, 2) is deliberately untested: one real survivor.
test("range", () => assert.equal(inRange(1, 2), true));
