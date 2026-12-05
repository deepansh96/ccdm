import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assignShards, listTestFiles, readCommittedTimings, timingsFromSummaries } from "../shard.mjs";
import { hookShell, PYTHON } from "./support/platform.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW = fs.readFileSync(path.join(ROOT, ".github", "workflows", "e2e.yml"), "utf8");
const FLOOR = path.join(ROOT, "tests", "e2e", "support", "python_floor.py");
const SHARD_SCRIPT = path.join(ROOT, "tests", "shard.mjs");

// The `jobs:` blocks of a workflow by job id, line-based so the contract needs
// no YAML dependency. Comment lines are dropped: a comment never satisfies a rule.
function workflowJobs(text) {
  const jobs = new Map();
  let inJobs = false;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) break;
    const header = line.match(/^ {2}([\w-]+):\s*$/);
    if (header) {
      current = header[1];
      jobs.set(current, []);
    } else if (current) {
      jobs.get(current).push(line);
    }
  }
  return new Map([...jobs].map(([id, lines]) => [id, lines.join("\n")]));
}

// The workflow without its comment lines, for the rules that read the whole file.
const uncommented = text => text.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join("\n");

const has = pattern => job => pattern.test(job);
const lacks = pattern => job => !pattern.test(job);
const ALL = "*";
const CHANGES = "changes";
const DOCS = "docs-only-e2e";
const LINUX = "local-fake-e2e";
const WINDOWS = "windows-e2e";
const MACOS = "macos-e2e";
const RESULT = "e2e-result";
const SHARDED = [LINUX, WINDOWS, MACOS];
const CONTINUES = /^\s*continue-on-error:/m;
const NPM_TEST = /^\s*(- )?run: npm test\s*$/m;
const NODE_22 = /node-version: 22\s*$/m;
const OMIT_OPTIONAL = /^\s*- run: npm ci --omit=optional\s*$/m;
const REPORT_DIR = /CCDM_E2E_REPORT_DIR: \$\{\{ runner\.temp \}\}\/e2e-report/;
const NEEDS_CHANGES = /^ {4}needs: changes\s*$/m;
const SKIPS_DOCS_ONLY = /^ {4}if: needs\.changes\.outputs\.docs_only != 'true'\s*$/m;
const RUNS_DOCS_ONLY = /^ {4}if: needs\.changes\.outputs\.docs_only == 'true'\s*$/m;
const SHARD_PICK = /^\s*node tests\/shard\.mjs "\$SHARD" "\$SHARDS" > "\$RUNNER_TEMP\/shard-files\.txt"\s*$/m;
const SHARD_RUN = /node tests\/run-e2e\.mjs "\$\{files\[@\]\}"/;
const WINDOWS_NODES = "node: ${{ fromJSON(github.event_name == 'pull_request' && !contains(github.event.pull_request.labels.*.name, 'ci:full') && '[24]' || '[22, 24]') }}";
const DOCS_ONLY_TESTS = ["documentation-audit", "ci-contract", "checkout-contract"];

// A sharded job's shard count, or null when its matrix's shard list is not
// exactly 1..SHARDS or it does not pick its files with tests/shard.mjs.
function shardSetup(job) {
  const count = job.match(/^\s*SHARDS: (\d+)\s*$/m);
  const list = job.match(/^\s*shard: \[([\d, ]+)\]\s*$/m);
  if (!count || !list || !/^\s*SHARD: \$\{\{ matrix\.shard \}\}\s*$/m.test(job) || !SHARD_PICK.test(job)) return null;
  const shards = Number(count[1]);
  const listed = list[1].split(",").map(Number);
  const expected = Array.from({ length: shards }, (_, index) => index + 1);
  if (shards < 1 || listed.join() !== expected.join()) return null;
  return { shards };
}

// The native packages are checked for, and after the install that could add them.
function assertsKoffiAbsent(job) {
  const install = job.search(/npm ci/);
  const check = job.search(/for package in node_modules\/koffi\b/);
  return install >= 0 && check > install && /\[ -e "\$package" \]/.test(job) && /exit 1/.test(job.slice(check));
}

// Every `uses:` names an action published by GitHub under actions/.
const onlyFirstPartyActions = text => [...text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].every(match => match[1].startsWith("actions/"));

// The test files a job hands to tests/run-e2e.mjs by name.
const namedTests = job => [...job.matchAll(/tests\/e2e\/([\w.-]+)\.test\.js/g)].map(match => match[1]);

// The rules every sharded job shares: it waits for the docs-only decision,
// runs each shard to the end, picks only its shard's files and reports them.
function shardRules(job, os, reportName) {
  return [
    { job, name: `${os} skips documentation-only pull requests`, ok: text => NEEDS_CHANGES.test(text) && SKIPS_DOCS_ONLY.test(text) },
    { job, name: `${os} runs every shard to the end`, ok: has(/^\s*fail-fast: false\s*$/m) },
    { job, name: `${os} shards match SHARDS`, ok: text => shardSetup(text) !== null },
    { job, name: `${os} runs only its shard's files`, ok: text => SHARD_PICK.test(text) && SHARD_RUN.test(text) && !NPM_TEST.test(text) },
    { job, name: `${os} refuses an empty shard`, ok: has(/has no test files[\s\S]*exit 1/) },
    { job, name: `${os} writes the per-file report`, ok: has(REPORT_DIR) },
    { job, name: `${os} uploads the report`, ok: has(/uses: actions\/upload-artifact@/) },
    { job, name: `${os} names each shard's report`, ok: has(reportName) },
  ];
}

const RULES = [
  { job: ALL, name: "runs on push to main", ok: has(/^ {2}push:\n {4}branches: \[main\]\s*$/m) },
  { job: ALL, name: "runs on pull_request", ok: has(/^ {2}pull_request:/m) },
  { job: ALL, name: "runs on workflow_dispatch", ok: has(/^ {2}workflow_dispatch:/m) },
  { job: ALL, name: "runs nightly", ok: has(/^ {2}schedule:\n {4}- cron: '[\d*]+ [\d*]+ \* \* \*'\s*$/m) },
  { job: ALL, name: "one run per pull request or ref", ok: has(/^concurrency:\n {2}group: e2e-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\s*$/m) },
  { job: ALL, name: "only pull request runs are cancelled", ok: has(/^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\s*$/m) },
  { job: ALL, name: "uses only actions published under actions/", ok: text => onlyFirstPartyActions(uncommented(text)) },
  { job: ALL, name: "launchctl and security never appear as real tools", ok: lacks(/\b(launchctl|security)\b/) },

  { job: CHANGES, name: "changes reads the pull request merge commit and its parents", ok: has(/^\s*fetch-depth: 2\s*$/m) },
  { job: CHANGES, name: "changes diffs the merge commit against its base", ok: has(/git diff --name-only HEAD\^1 HEAD/) },
  { job: CHANGES, name: "changes calls only pull requests documentation-only", ok: text => /^\s*docs_only=false\s*$/m.test(text) && /if \[ "\$EVENT" = "pull_request" \]/.test(text) },
  { job: CHANGES, name: "changes counts only docs/, .mex/ and Markdown as documentation", ok: has(/^\s*docs\/\*\|\.mex\/\*\|\*\.md\) ;;\s*$/m) },
  { job: CHANGES, name: "changes treats any other file as code", ok: has(/^\s*\*\) echo "not documentation: \$file"; docs_only=false; break ;;\s*$/m) },
  { job: CHANGES, name: "changes publishes docs_only", ok: text => /docs_only: \$\{\{ steps\.diff\.outputs\.docs_only \}\}/.test(text) && /"docs_only=\$docs_only" >> "\$GITHUB_OUTPUT"/.test(text) },

  { job: DOCS, name: "docs-only runs only for documentation-only pull requests", ok: text => NEEDS_CHANGES.test(text) && RUNS_DOCS_ONLY.test(text) },
  { job: DOCS, name: "docs-only runs the documentation and contract tests", ok: text => /node tests\/run-e2e\.mjs/.test(text) && DOCS_ONLY_TESTS.every(name => namedTests(text).includes(name)) },
  { job: DOCS, name: "docs-only can fail the PR", ok: lacks(CONTINUES) },

  { job: LINUX, name: "linux runs on ubuntu", ok: has(/runs-on: ubuntu-latest/) },
  { job: LINUX, name: "linux uses Node 22", ok: has(NODE_22) },
  { job: LINUX, name: "linux omits optional packages", ok: has(OMIT_OPTIONAL) },
  { job: LINUX, name: "linux asserts koffi is absent", ok: assertsKoffiAbsent },
  { job: LINUX, name: "linux verifies host tools", ok: has(/apt-get install -y zsh python3 jq/) },
  { job: LINUX, name: "linux can fail the PR", ok: lacks(CONTINUES) },
  { job: LINUX, name: "linux names each shard's check", ok: has(/^ {4}name: local-fake-e2e \(shard \$\{\{ matrix\.shard \}\}\)\s*$/m) },
  ...shardRules(LINUX, "linux", /name: local-fake-e2e-report-shard-\$\{\{ matrix\.shard \}\}/),

  { job: WINDOWS, name: "windows runs on windows", ok: has(/runs-on: windows-latest/) },
  { job: WINDOWS, name: "windows runs Node 24 on pull requests and Node 22 and 24 otherwise", ok: job => job.split("\n").some(line => line.trim() === WINDOWS_NODES) },
  { job: WINDOWS, name: "windows uses Python 3.11", ok: has(/python-version: '3\.11'/) },
  { job: WINDOWS, name: "windows can fail the PR", ok: lacks(CONTINUES) },
  { job: WINDOWS, name: "windows stops each shard at 45 minutes", ok: has(/^ {4}timeout-minutes: 45\s*$/m) },
  { job: WINDOWS, name: "windows names each shard's check", ok: has(/^ {4}name: windows-e2e \(Node \$\{\{ matrix\.node \}\}, shard \$\{\{ matrix\.shard \}\}\)\s*$/m) },
  { job: WINDOWS, name: "windows reruns a failed file once", ok: has(/^\s*CCDM_E2E_NO_RERUN: "0"\s*$/m) },
  ...shardRules(WINDOWS, "windows", /name: windows-e2e-report-node-\$\{\{ matrix\.node \}\}-shard-\$\{\{ matrix\.shard \}\}/),

  { job: MACOS, name: "macos runs on macos", ok: has(/runs-on: macos-latest/) },
  { job: MACOS, name: "macos uses Node 22", ok: has(NODE_22) },
  { job: MACOS, name: "macos can fail the PR", ok: lacks(CONTINUES) },
  { job: MACOS, name: "macos omits optional packages", ok: has(OMIT_OPTIONAL) },
  { job: MACOS, name: "macos asserts koffi is absent", ok: assertsKoffiAbsent },
  { job: MACOS, name: "macos exports /usr/bin/python3 as CCDM_PYTHON", ok: has(/^\s*CCDM_PYTHON: \/usr\/bin\/python3\s*$/m) },
  { job: MACOS, name: "macos puts /usr/bin first on PATH", ok: has(/echo \/usr\/bin >> "\$GITHUB_PATH"/) },
  { job: MACOS, name: "macos asserts Python 3.9", ok: has(/sys\.version_info\[:2\] == \(3, 9\)/) },
  { job: MACOS, name: "macos installs Pillow for the user", ok: has(/\/usr\/bin\/python3 -m pip install --user Pillow/) },
  { job: MACOS, name: "macos runs vermin with --eval-annotations", ok: has(/vermin" --target=3\.9- --eval-annotations --violations scripts\//) },
  { job: MACOS, name: "macos checks union annotations", ok: has(/\/usr\/bin\/python3 tests\/e2e\/support\/python_floor\.py annotations scripts/) },
  { job: MACOS, name: "macos imports every ccdmlib module", ok: has(/\/usr\/bin\/python3 tests\/e2e\/support\/python_floor\.py imports scripts/) },
  { job: MACOS, name: "macos loads thread-supervisor", ok: has(/\/usr\/bin\/python3 scripts\/thread-supervisor\.py --help/) },
  { job: MACOS, name: "macos loads conversation-reminder-service", ok: has(/\/usr\/bin\/python3 scripts\/conversation-reminder-service\.py --help/) },
  { job: MACOS, name: "macos loads usage-stats-poster", ok: has(/\/usr\/bin\/python3 scripts\/usage-stats-poster\.py --help/) },
  { job: MACOS, name: "macos loads resolve-codex-home", ok: has(/\/usr\/bin\/python3 -c "import runpy; runpy\.run_path\('scripts\/resolve-codex-home\.py'/) },
  { job: MACOS, name: "macos installs Homebrew tmux", ok: has(/brew install tmux/) },
  { job: MACOS, name: "macos names each shard's check", ok: has(/^ {4}name: macos-e2e \(shard \$\{\{ matrix\.shard \}\}\)\s*$/m) },
  { job: MACOS, name: "macos never uses mapfile, which the Mac's bash 3.2 lacks", ok: lacks(/\bmapfile\b/) },
  ...shardRules(MACOS, "macos", /name: macos-e2e-report-shard-\$\{\{ matrix\.shard \}\}/),

  { job: RESULT, name: "e2e-result waits for every job", ok: has(/^ {4}needs: \[changes, docs-only-e2e, local-fake-e2e, windows-e2e, macos-e2e\]\s*$/m) },
  { job: RESULT, name: "e2e-result runs whatever the jobs did", ok: has(/^ {4}if: always\(\)\s*$/m) },
  { job: RESULT, name: "e2e-result fails unless changes passed", ok: text => /CHANGES: \$\{\{ needs\.changes\.result \}\}/.test(text) && /if \[ "\$CHANGES" != "success" \]; then\n\s*exit 1/.test(text) },
  { job: RESULT, name: "e2e-result fails on any job that did not pass or skip", ok: text => /RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/.test(text) && /^\s*success\|skipped\) ;;\n\s*\*\) exit 1 ;;\s*$/m.test(text) },
];

function violations(text) {
  const jobs = workflowJobs(text);
  return RULES.filter(rule => !rule.ok(rule.job === ALL ? text : jobs.get(rule.job) ?? "")).map(rule => rule.name);
}

// Replaces `from` inside one job's block, or anywhere for ALL.
function mutated(job, from, to) {
  let start = 0;
  let end = WORKFLOW.length;
  if (job !== ALL) {
    start = WORKFLOW.indexOf(`\n  ${job}:\n`);
    assert.ok(start >= 0, `no job ${job}`);
    const next = WORKFLOW.slice(start + 1).search(/\n {2}[\w-]+:\n/);
    if (next >= 0) end = start + 1 + next;
  }
  const block = WORKFLOW.slice(start, end);
  assert.ok(block.includes(from), `${job} does not hold ${JSON.stringify(from)}`);
  return `${WORKFLOW.slice(0, start)}${block.replace(from, to)}${WORKFLOW.slice(end)}`;
}

const REAL_TOOL_STEP = "      - run: brew install tmux\n      - run: launchctl list";
const SECURITY_STEP = "      - run: brew install tmux\n      - run: security find-generic-password";
const SHARD_PICK_LINE = 'node tests/shard.mjs "$SHARD" "$SHARDS" > "$RUNNER_TEMP/shard-files.txt"';

// The mutation that breaks each shared shard rule in `job`.
function shardBreaks(job, os, reportSuffix) {
  return {
    [`${os} skips documentation-only pull requests`]: [job, "docs_only != 'true'", "docs_only == 'true'"],
    [`${os} runs every shard to the end`]: [job, "fail-fast: false", "fail-fast: true"],
    [`${os} shards match SHARDS`]: [job, "SHARDS: ", "SHARDS: 1"],
    [`${os} runs only its shard's files`]: [job, 'node tests/run-e2e.mjs "${files[@]}"', "npm test"],
    [`${os} refuses an empty shard`]: [job, "has no test files", "is fine"],
    [`${os} writes the per-file report`]: [job, "CCDM_E2E_REPORT_DIR", "CCDM_E2E_OTHER_DIR"],
    [`${os} uploads the report`]: [job, "actions/upload-artifact@v4", "actions/cache@v4"],
    [`${os} names each shard's report`]: [job, reportSuffix, ""],
  };
}

const BREAKS = {
  "runs on push to main": [ALL, "  push:\n    branches: [main]\n", "  push:\n"],
  "runs on pull_request": [ALL, "  pull_request:\n", ""],
  "runs on workflow_dispatch": [ALL, "  workflow_dispatch:\n", ""],
  "runs nightly": [ALL, "  schedule:\n", "  other:\n"],
  "one run per pull request or ref": [ALL, "group: e2e-${{ github.event.pull_request.number || github.ref }}", "group: e2e-${{ github.sha }}"],
  "only pull request runs are cancelled": [ALL, "cancel-in-progress: ${{ github.event_name == 'pull_request' }}", "cancel-in-progress: true"],
  "uses only actions published under actions/": [CHANGES, "uses: actions/checkout@v4", "uses: dorny/paths-filter@v3"],
  "launchctl and security never appear as real tools": [MACOS, "      - name: Install tmux for the real-tools suite\n        run: brew install tmux", REAL_TOOL_STEP],

  "changes reads the pull request merge commit and its parents": [CHANGES, "fetch-depth: 2", "fetch-depth: 1"],
  "changes diffs the merge commit against its base": [CHANGES, "git diff --name-only HEAD^1 HEAD", "git diff --name-only HEAD"],
  "changes calls only pull requests documentation-only": [CHANGES, '[ "$EVENT" = "pull_request" ]', '[ -n "$EVENT" ]'],
  "changes counts only docs/, .mex/ and Markdown as documentation": [CHANGES, "docs/*|.mex/*|*.md) ;;", "docs/*|.mex/*|*.md|scripts/*) ;;"],
  "changes treats any other file as code": [CHANGES, 'echo "not documentation: $file"; docs_only=false; break ;;', 'echo "not documentation: $file" ;;'],
  "changes publishes docs_only": [CHANGES, '>> "$GITHUB_OUTPUT"', ""],

  "docs-only runs only for documentation-only pull requests": [DOCS, "docs_only == 'true'", "docs_only != 'false'"],
  "docs-only runs the documentation and contract tests": [DOCS, "tests/e2e/documentation-audit.test.js", ""],
  "docs-only can fail the PR": [DOCS, "    timeout-minutes: 15", "    timeout-minutes: 15\n    continue-on-error: true"],

  "linux runs on ubuntu": [LINUX, "ubuntu-latest", "macos-latest"],
  "linux uses Node 22": [LINUX, "node-version: 22", "node-version: 20"],
  "linux omits optional packages": [LINUX, "npm ci --omit=optional", "npm ci"],
  "linux asserts koffi is absent": [LINUX, "for package in node_modules/koffi ", "for package in "],
  "linux verifies host tools": [LINUX, "apt-get install -y zsh python3 jq || { sudo apt-get update && sudo apt-get install -y zsh python3 jq; }", "apt-get install -y python3"],
  "linux can fail the PR": [LINUX, "    runs-on: ubuntu-latest", "    runs-on: ubuntu-latest\n    continue-on-error: true"],
  "linux names each shard's check": [LINUX, "    name: local-fake-e2e (shard ${{ matrix.shard }})", "    name: local-fake-e2e"],
  ...shardBreaks(LINUX, "linux", "-shard-${{ matrix.shard }}"),

  "windows runs on windows": [WINDOWS, "windows-latest", "ubuntu-latest"],
  "windows runs Node 24 on pull requests and Node 22 and 24 otherwise": [WINDOWS, "&& '[24]' || '[22, 24]'", "&& '[22]' || '[22, 24]'"],
  "windows uses Python 3.11": [WINDOWS, "python-version: '3.11'", "python-version: '3.13'"],
  "windows can fail the PR": [WINDOWS, "    timeout-minutes: 45", "    timeout-minutes: 45\n    continue-on-error: ${{ matrix.node == 22 }}"],
  "windows stops each shard at 45 minutes": [WINDOWS, "timeout-minutes: 45", "timeout-minutes: 90"],
  "windows names each shard's check": [WINDOWS, ", shard ${{ matrix.shard }})", ")"],
  "windows reruns a failed file once": [WINDOWS, 'CCDM_E2E_NO_RERUN: "0"', 'CCDM_E2E_NO_RERUN: "1"'],
  ...shardBreaks(WINDOWS, "windows", "-shard-${{ matrix.shard }}"),

  "macos runs on macos": [MACOS, "macos-latest", "ubuntu-latest"],
  "macos uses Node 22": [MACOS, "node-version: 22", "node-version: 24"],
  "macos can fail the PR": [MACOS, "    timeout-minutes: 60", "    timeout-minutes: 60\n    continue-on-error: true"],
  "macos omits optional packages": [MACOS, "npm ci --omit=optional", "npm ci"],
  "macos asserts koffi is absent": [MACOS, "for package in node_modules/koffi ", "for package in "],
  "macos exports /usr/bin/python3 as CCDM_PYTHON": [MACOS, "CCDM_PYTHON: /usr/bin/python3", "CCDM_PYTHON: /opt/homebrew/bin/python3"],
  "macos puts /usr/bin first on PATH": [MACOS, 'echo /usr/bin >> "$GITHUB_PATH"', "true"],
  "macos asserts Python 3.9": [MACOS, "== (3, 9)", "== (3, 11)"],
  "macos installs Pillow for the user": [MACOS, "pip install --user Pillow", "pip install Pillow"],
  "macos runs vermin with --eval-annotations": [MACOS, " --eval-annotations", ""],
  "macos checks union annotations": [MACOS, "python_floor.py annotations scripts", "python_floor.py --version"],
  "macos imports every ccdmlib module": [MACOS, "python_floor.py imports scripts", "python_floor.py --version"],
  "macos loads thread-supervisor": [MACOS, "scripts/thread-supervisor.py --help", "scripts/other.py --help"],
  "macos loads conversation-reminder-service": [MACOS, "scripts/conversation-reminder-service.py --help", "scripts/other.py --help"],
  "macos loads usage-stats-poster": [MACOS, "scripts/usage-stats-poster.py --help", "scripts/other.py --help"],
  "macos loads resolve-codex-home": [MACOS, "scripts/resolve-codex-home.py", "scripts/other.py"],
  "macos installs Homebrew tmux": [MACOS, "brew install tmux", "brew install jq"],
  "macos names each shard's check": [MACOS, "    name: macos-e2e (shard ${{ matrix.shard }})", "    name: macos-e2e"],
  "macos never uses mapfile, which the Mac's bash 3.2 lacks": [MACOS, "          files=()\n", "          mapfile -t files < /dev/null\n"],
  ...shardBreaks(MACOS, "macos", "-shard-${{ matrix.shard }}"),

  "e2e-result waits for every job": [RESULT, "docs-only-e2e, local-fake-e2e, windows-e2e, macos-e2e]", "local-fake-e2e, windows-e2e, macos-e2e]"],
  "e2e-result runs whatever the jobs did": [RESULT, "    if: always()", "    if: success()"],
  "e2e-result fails unless changes passed": [RESULT, 'if [ "$CHANGES" != "success" ]; then', 'if [ "$CHANGES" = "never" ]; then'],
  "e2e-result fails on any job that did not pass or skip": [RESULT, "success|skipped) ;;", "success|skipped|failure|cancelled) ;;"],
};

test("the workflow has its six jobs, each in its required shape", () => {
  assert.deepEqual([...workflowJobs(WORKFLOW).keys()], [CHANGES, DOCS, LINUX, WINDOWS, MACOS, RESULT]);
  assert.deepEqual(violations(WORKFLOW), []);
});

test("every shape rule fails when the workflow breaks it", () => {
  assert.equal(new Set(RULES.map(rule => rule.name)).size, RULES.length, "two rules share a name");
  assert.deepEqual(Object.keys(BREAKS).sort(), RULES.map(rule => rule.name).sort());
  for (const [name, [job, from, to]] of Object.entries(BREAKS)) {
    assert.ok(violations(mutated(job, from, to)).includes(name), `breaking "${name}" went unnoticed`);
  }
});

test("each real-tool name, a removed job, a third-party action and a late koffi check are all caught", () => {
  assert.ok(violations(mutated(MACOS, "      - name: Install tmux for the real-tools suite\n        run: brew install tmux", SECURITY_STEP))
    .includes("launchctl and security never appear as real tools"));

  const withoutResult = WORKFLOW.slice(0, WORKFLOW.indexOf("\n  # One check that stays named the same"));
  assert.ok(violations(withoutResult).includes("e2e-result waits for every job"));

  // A third-party action in a comment is not a step; one in any job is caught.
  assert.deepEqual(violations(`${WORKFLOW}\n# - uses: dorny/paths-filter@v3\n`), []);
  assert.ok(violations(mutated(MACOS, "uses: actions/checkout@v4", "uses: someone/checkout@v4"))
    .includes("uses only actions published under actions/"));

  const jobs = workflowJobs(WORKFLOW);
  const koffiFirst = 'for package in node_modules/koffi; do [ -e "$package" ] && exit 1; done\n- run: npm ci --omit=optional\n';
  assert.equal(assertsKoffiAbsent(koffiFirst), false);
  assert.equal(assertsKoffiAbsent(jobs.get(LINUX)), true);
});

test("the job reader keeps blocks apart and ignores comments", () => {
  const text = [
    "name: x", "jobs:", "  one:", "    # continue-on-error: true", "    runs-on: a",
    "  two:", "    runs-on: b", "other:", "  three:", "    runs-on: c",
  ].join("\n");
  assert.deepEqual([...workflowJobs(text)], [["one", "    runs-on: a"], ["two", "    runs-on: b"]]);
});

// Runs the changes job's own script on a list of changed files and returns docs_only.
// The script is POSIX sh, so it runs under the harness's sh (Git's sh.exe on
// Windows); a shell function stands in for git: `rev-parse` finds a merge
// commit and `diff` prints the list.
function docsOnlyFor(event, changed) {
  const job = workflowJobs(WORKFLOW).get(CHANGES);
  const script = job.match(/run: \|\n([\s\S]*?)(?=\n {4}\S|$)/)[1].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdm-ci-changes-"));
  try {
    const shPath = file => file.split(path.sep).join("/");
    fs.writeFileSync(path.join(dir, "changed.txt"), changed.map(file => `${file}\n`).join(""));
    const standIn = 'git() { if [ "$1" = diff ]; then cat "$CHANGED"; fi; return 0; }\n';
    const output = path.join(dir, "output");
    const run = spawnSync(hookShell(), ["-e", "-c", `${standIn}${script}`], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, CHANGED: shPath(path.join(dir, "changed.txt")), EVENT: event, RUNNER_TEMP: shPath(dir), GITHUB_OUTPUT: shPath(output) },
    });
    assert.equal(run.status, 0, run.stderr);
    return fs.readFileSync(output, "utf8").trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the changes job calls a pull request documentation-only only when every changed file is documentation", () => {
  assert.equal(docsOnlyFor("pull_request", ["README.md", "docs/guide/x.png", ".mex/ROUTER.md", "tests/e2e/README.md"]), "docs_only=true");
  assert.equal(docsOnlyFor("pull_request", ["README.md", "scripts/router.js"]), "docs_only=false");
  assert.equal(docsOnlyFor("pull_request", [".github/workflows/e2e.yml"]), "docs_only=false");
  assert.equal(docsOnlyFor("pull_request", ["tests/e2e/timings.json"]), "docs_only=false");
  assert.equal(docsOnlyFor("pull_request", []), "docs_only=false");
  for (const event of ["push", "schedule", "workflow_dispatch"]) assert.equal(docsOnlyFor(event, ["README.md"]), "docs_only=false", event);
});

// A test file that reads a tracked Markdown file has to run on a docs-only PR.
const READS_MARKDOWN = /readFileSync\(\s*(?:path\.join\([^()]*?)?["'`][^"'`\n]*\.md["'`]/;

test("every test file that reads a tracked Markdown file runs in docs-only-e2e", () => {
  const named = namedTests(workflowJobs(WORKFLOW).get(DOCS));
  const readers = listTestFiles(ROOT)
    .filter(file => READS_MARKDOWN.test(fs.readFileSync(path.join(ROOT, file), "utf8")))
    .map(file => path.basename(file, ".test.js"));
  assert.ok(readers.includes("documentation-audit") && readers.includes("checkout-contract"), readers.join());
  assert.deepEqual(readers.filter(name => !named.includes(name)), []);
  for (const name of named) assert.ok(fs.existsSync(path.join(ROOT, "tests", "e2e", `${name}.test.js`)), `${name}.test.js does not exist`);
  assert.equal(READS_MARKDOWN.test('fs.readFileSync(path.join(REPO, "README.md"), "utf8")'), true);
  assert.equal(READS_MARKDOWN.test('fs.readFileSync(inRepo(workspace, "CLAUDE.local.md"))'), false);
});

// Every test file the runner would find, as repo-relative paths. The folder is
// read here on its own, so a file anyone adds joins the coverage check.
function allTestFiles() {
  return fs.readdirSync(path.join(ROOT, "tests", "e2e"), { recursive: true })
    .map(file => `tests/e2e/${file.split(path.sep).join("/")}`)
    .filter(file => file.endsWith(".test.js"))
    .sort();
}

// The files tests/shard.mjs itself prints for one shard.
function cliPick(shard, shards) {
  const run = spawnSync(process.execPath, [SHARD_SCRIPT, String(shard), String(shards)], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  if (run.status !== 0) throw new Error(run.stderr.trim().split(/\r?\n/).pop());
  return run.stdout.split(/\r?\n/).filter(Boolean);
}

// Picks every shard and returns the problems.
function shardProblems(shards, expected, pick = cliPick) {
  const problems = [];
  const seen = new Map();
  for (let shard = 1; shard <= shards; shard += 1) {
    let files;
    try {
      files = pick(shard, shards);
    } catch (error) {
      problems.push(`shard ${shard} failed: ${error.message}`);
      continue;
    }
    if (!files.length) problems.push(`shard ${shard} has no files`);
    for (const file of files) seen.set(file, [...(seen.get(file) ?? []), shard]);
  }
  for (const file of expected) {
    const shards = seen.get(file) ?? [];
    if (shards.length === 0) problems.push(`${file} is in no shard`);
    if (shards.length > 1) problems.push(`${file} is in shards ${shards.join(", ")}`);
  }
  for (const file of seen.keys()) if (!expected.includes(file)) problems.push(`${file} is not a test file`);
  return problems;
}

test("every test file runs in exactly one shard of every sharded job", () => {
  const expected = allTestFiles();
  assert.ok(expected.length > 50, `only ${expected.length} test files found`);
  assert.ok(expected.includes("tests/e2e/ci-contract.test.js"));
  assert.deepEqual(listTestFiles(ROOT), expected);
  const jobs = workflowJobs(WORKFLOW);
  const counts = Object.fromEntries(SHARDED.map(job => [job, shardSetup(jobs.get(job))?.shards]));
  assert.deepEqual(counts, { [LINUX]: 2, [WINDOWS]: 5, [MACOS]: 2 });
  for (const shards of new Set([...Object.values(counts), 3])) {
    assert.deepEqual(shardProblems(shards, expected), [], `${shards} shards`);
  }
});

test("the shard check fails when a file is left out or runs twice, and refuses a bad shard", () => {
  const expected = allTestFiles();
  const timings = readCommittedTimings();
  const pick = (shard, shards) => assignShards(expected, timings, shards)[shard - 1];
  assert.deepEqual(shardProblems(5, expected, pick), []);

  const dropsFirst = (shard, shards) => pick(shard, shards).filter(file => file !== expected[0]);
  assert.deepEqual(shardProblems(5, expected, dropsFirst), [`${expected[0]} is in no shard`]);

  const secondEverywhere = (shard, shards) => [...new Set([...pick(shard, shards), expected[1]])];
  assert.deepEqual(shardProblems(3, expected, secondEverywhere), [`${expected[1]} is in shards 1, 2, 3`]);

  assert.deepEqual(shardProblems(2, [...expected, "tests/e2e/planted.test.js"], pick), ["tests/e2e/planted.test.js is in no shard"]);

  for (const args of [["0", "2"], ["3", "2"], ["1", "0"], ["x", "2"]]) {
    const run = spawnSync(process.execPath, [SHARD_SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", windowsHide: true, env: { ...process.env, SHARD: "", SHARDS: "" } });
    assert.equal(run.status, 2, `${args.join(" of ")}: ${run.stdout}`);
    assert.match(run.stderr, /is not a shard/);
  }
  assert.equal(shardSetup(workflowJobs(WORKFLOW).get(WINDOWS).replace("shard: [1, 2, 3, 4, 5]", "shard: [1, 2]")), null);
  assert.equal(shardSetup(workflowJobs(WORKFLOW).get(MACOS).replace(SHARD_PICK_LINE, "true")), null);
});

test("shards are packed longest first by timings and files without one are dealt round-robin", () => {
  const timings = { "a.test.js": 10, "b.test.js": 9, "c.test.js": 2, "d.test.js": 1 };
  const known = Object.keys(timings);
  assert.deepEqual(assignShards(known, timings, 2), [["a.test.js", "d.test.js"], ["b.test.js", "c.test.js"]]);
  assert.deepEqual(assignShards([...known, "z.test.js", "x.test.js", "y.test.js"], timings, 2),
    [["a.test.js", "d.test.js", "x.test.js", "z.test.js"], ["b.test.js", "c.test.js", "y.test.js"]]);
  assert.deepEqual(assignShards(["q.test.js", "p.test.js", "r.test.js"], {}, 2), [["p.test.js", "r.test.js"], ["q.test.js"]]);
  assert.deepEqual(assignShards(known, timings, 1), [["a.test.js", "b.test.js", "c.test.js", "d.test.js"]]);
  // The order files are listed in never changes the split.
  assert.deepEqual(assignShards([...known].reverse(), timings, 2), assignShards(known, timings, 2));
  assert.throws(() => assignShards(known, timings, 0), /not a shard count/);
});

test("the committed timings balance the shards and every platform entry wins over the default", t => {
  const expected = allTestFiles();
  const committed = readCommittedTimings();
  const known = expected.filter(file => Object.hasOwn(committed, file));
  assert.ok(known.length >= expected.length * 0.9, `timings.json knows only ${known.length} of ${expected.length} test files`);
  for (const shards of [2, 3, 5]) {
    const totals = assignShards(known, committed, shards).map(files => files.reduce((sum, file) => sum + committed[file], 0));
    const mean = totals.reduce((sum, ms) => sum + ms, 0) / shards;
    assert.ok(Math.max(...totals) <= mean * 1.1, `${shards} shards: ${totals.join(", ")}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdm-ci-timings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "timings.json");
  fs.writeFileSync(file, JSON.stringify({ files: { a: 1, b: 2, c: "slow" }, platforms: { win32: { a: 5 } } }));
  assert.deepEqual(readCommittedTimings(file, "win32"), { a: 5, b: 2 });
  assert.deepEqual(readCommittedTimings(file, "linux"), { a: 1, b: 2 });
  assert.deepEqual(readCommittedTimings(path.join(dir, "missing.json"), "linux"), {});
  fs.writeFileSync(file, "not json");
  assert.deepEqual(readCommittedTimings(file, "linux"), {});
});

test("--update-timings averages each platform's summaries and keeps the slowest platform as the default", () => {
  const summary = (platform, files) => ({ platform, files: Object.entries(files).map(([label, durationMs]) => ({ label, durationMs })) });
  const next = timingsFromSummaries([
    summary("win32", { a: 100, b: 10 }),
    summary("win32", { a: 300 }),
    summary("darwin", { a: 50, b: 40 }),
  ], { about: "kept", platforms: { linux: { a: 7, c: 70 }, darwin: { gone: 1 } } });
  assert.deepEqual(next, {
    about: "kept",
    files: { a: 200, b: 40, c: 70 },
    platforms: { darwin: { a: 50, b: 40 }, linux: { a: 7, c: 70 }, win32: { a: 200, b: 10 } },
  });
});

// The closed list of skip categories decided on #258. windows-skip-budget.test.js
// checks each entry in full; this keeps the list itself from growing unnoticed.
const SKIP_CATEGORIES = ["darwin-only", "posix-signals", "tmux-backend", "posix-pair", "windows-refused-d2", "posix-only-behaviour"];

function skipBudgetProblems(entries) {
  const problems = [];
  for (const entry of entries) {
    const name = `${entry.file} :: ${entry.test}`;
    if (typeof entry.category !== "string" || entry.category === "") problems.push(`${name} has no category`);
    // A `gap` is allowed only when windows-skip-budget.test.js names it; that test checks it.
    else if (entry.category !== "gap" && !SKIP_CATEGORIES.includes(entry.category)) {
      problems.push(`${name} has the category "${entry.category}"`);
    }
  }
  return problems;
}

test("every Windows skip budget entry has a category from the closed list", () => {
  const budgetTest = fs.readFileSync(path.join(ROOT, "tests", "e2e", "windows-skip-budget.test.js"), "utf8");
  const declared = budgetTest.match(/^const CLOSED_CATEGORIES = (\[[^\]]*\]);$/m);
  assert.ok(declared, "windows-skip-budget.test.js no longer declares CLOSED_CATEGORIES");
  assert.deepEqual(JSON.parse(declared[1]), SKIP_CATEGORIES);

  const { skips } = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "e2e", "windows-skip-budget.json"), "utf8"));
  assert.ok(skips.length > 0);
  assert.deepEqual(skipBudgetProblems(skips), []);

  const planted = { file: "planted.test.js", test: "t", tag: "posix", reason: "r" };
  assert.deepEqual(skipBudgetProblems([...skips, planted]), ["planted.test.js :: t has no category"]);
  assert.deepEqual(skipBudgetProblems([...skips, { ...planted, category: "flaky" }]), ['planted.test.js :: t has the category "flaky"']);
  for (const category of SKIP_CATEGORIES) assert.deepEqual(skipBudgetProblems([{ ...planted, category }]), [], category);
});

function floorRun(t, mode, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdm-python-floor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return spawnSync(PYTHON, [FLOOR, mode, dir], { encoding: "utf8", windowsHide: true });
}

test("the annotation floor rejects `int | None` without the future import, and nothing else", t => {
  const union = "def f(x: int | None) -> None:\n    return None\n";
  const bad = floorRun(t, "annotations", { "bad.py": union });
  assert.equal(bad.status, 1, bad.stderr || bad.stdout);
  assert.match(bad.stderr, /bad\.py:1: `X \| Y` annotation/);

  const returned = floorRun(t, "annotations", { "bad.py": "def f() -> str | None:\n    return None\n" });
  assert.equal(returned.status, 1, returned.stderr || returned.stdout);
  const variable = floorRun(t, "annotations", { "bad.py": "x: int | None = None\n" });
  assert.equal(variable.status, 1, variable.stderr || variable.stdout);

  const fine = floorRun(t, "annotations", {
    "future.py": `"""Doc."""\nfrom __future__ import annotations\n\n${union}`,
    "bitwise.py": "import os\nFLAGS: int = os.O_RDWR | os.O_CREAT\n\ndef f(mode=os.O_RDWR | os.O_CREAT):\n    return mode\n",
    "quoted.py": 'def f(x: "int | None") -> None:\n    return None\n',
  });
  assert.equal(fine.status, 0, fine.stderr || fine.stdout);
});

test("the annotation floor also reads Python heredocs in shell scripts", t => {
  const script = body => `#!/bin/zsh\npython3 - "$1" <<'PY'\n${body}PY\necho done\n`;
  const union = "def find_pid() -> int | None:\n    return None\n";
  const bad = floorRun(t, "annotations", { "start.sh": script(union) });
  assert.equal(bad.status, 1, bad.stderr || bad.stdout);
  assert.match(bad.stderr, /start\.sh:3: `X \| Y` annotation/);

  const second = floorRun(t, "annotations", { "start.sh": `${script("x = 1\n")}${script(union)}` });
  assert.equal(second.status, 1, second.stderr || second.stdout);
  assert.match(second.stderr, /start\.sh:8: `X \| Y` annotation/);

  const broken = floorRun(t, "annotations", { "start.sh": script("def (:\n") });
  assert.equal(broken.status, 1, broken.stderr || broken.stdout);
  assert.match(broken.stderr, /does not parse/);

  const fine = floorRun(t, "annotations", {
    "future.sh": script(`from __future__ import annotations\n${union}`),
    "quoted.sh": script('def find_pid() -> "int | None":\n    return None\n'),
    "other.sh": "cat <<'EOF'\ndef f() -> int | None: not python\nEOF\n",
  });
  assert.equal(fine.status, 0, fine.stderr || fine.stdout);
});

test("the import floor fails when a ccdmlib module cannot be imported, and walks subpackages", t => {
  const good = { "ccdmlib/__init__.py": "", "ccdmlib/sub/__init__.py": "", "ccdmlib/sub/fine.py": "VALUE = 1\n" };
  const passing = floorRun(t, "imports", good);
  assert.equal(passing.status, 0, passing.stderr || passing.stdout);

  const failing = floorRun(t, "imports", { ...good, "ccdmlib/sub/bad.py": "import no_such_module_on_this_os\n" });
  assert.equal(failing.status, 1, failing.stderr || failing.stdout);
  assert.match(failing.stderr, /ccdmlib\.sub\.bad: ModuleNotFoundError/);

  const empty = floorRun(t, "imports", { "other.py": "" });
  assert.equal(empty.status, 1, empty.stderr || empty.stdout);
});
