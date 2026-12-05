import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { fixtureWorkspace, recordStart } from "./workspace.js";

recordStart("slow");
fixtureWorkspace();

// Passes after a while, and logs when it is done, so a test can tell what the
// runner started while this file was still running.
test("runner fixture passes slowly", async () => {
  await new Promise(resolve => setTimeout(resolve, Number(process.env.CCDM_RUNNER_FIXTURE_SLOW_MS ?? 3000)));
  if (process.env.CCDM_RUNNER_FIXTURE_LOG) fs.appendFileSync(process.env.CCDM_RUNNER_FIXTURE_LOG, "slow done\n");
  assert.ok(true);
});
