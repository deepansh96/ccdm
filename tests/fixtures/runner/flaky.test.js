import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { fixtureWorkspace, recordStart } from "./workspace.js";

recordStart("flaky");
fixtureWorkspace();

// Fails on its first start in a run and passes on every later one.
test("runner fixture fails only on its first start", () => {
  const log = process.env.CCDM_RUNNER_FIXTURE_LOG;
  const starts = log ? fs.readFileSync(log, "utf8").split("\n").filter(line => line === "flaky").length : 1;
  assert.ok(starts > 1, "first start");
});
