import test from "node:test";
import assert from "node:assert/strict";
import { clampEffort, clampEffortForModel, setSupportedEfforts } from "../src/reasoning-effort.ts";

const QWEN4 = ["low", "high", "xhigh"];

test("clampEffort: supported level is unchanged", () => {
  assert.equal(clampEffort("high", QWEN4), "high");
});
test("clampEffort: unsupported in between goes to the next lower level", () => {
  assert.equal(clampEffort("medium", QWEN4), "low");
});
test("clampEffort: below the lowest supported goes to the lowest", () => {
  assert.equal(clampEffort("minimal", QWEN4), "low");
});
test("clampEffort: above the top goes to the top", () => {
  assert.equal(clampEffort("max", QWEN4), "xhigh");
});
test("clampEffort: off is untouched", () => {
  assert.equal(clampEffort("off", QWEN4), "off");
});
test("clampEffort: empty, unknown or missing list leaves the request", () => {
  assert.equal(clampEffort("medium", []), "medium");
  assert.equal(clampEffort("medium", ["bogus"]), "medium");
  assert.equal(clampEffort("medium", undefined), "medium");
});

test("clampEffortForModel: uses the levels recorded for that endpoint and model", () => {
  const m = { id: "q", baseUrl: "http://x:8080/v1" };
  assert.equal(clampEffortForModel(m, "medium"), "medium");
  setSupportedEfforts(m, QWEN4);
  assert.equal(clampEffortForModel(m, "medium"), "low");
  assert.equal(clampEffortForModel({ id: "other", baseUrl: m.baseUrl }, "medium"), "medium");
  setSupportedEfforts(m, []);
  assert.equal(clampEffortForModel(m, "medium"), "medium");
});
