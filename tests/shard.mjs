#!/usr/bin/env node
// Splits the E2E suite into CI shards by test file, balanced by duration.
//
// Usage:
//   node tests/shard.mjs <shard> <shards>     (or SHARD=<shard> SHARDS=<shards>)
//     Prints the repo-relative path of every tests/e2e/**/*.test.js file in that
//     shard, one per line, longest first.
//   node tests/shard.mjs --update-timings <report dir>...
//     Rewrites tests/e2e/timings.json from the summary.json files that
//     CCDM_E2E_REPORT_DIR runs left in those directories (for example the
//     downloaded `*-e2e-report-*` artifacts of one CI run).
//
// tests/e2e/timings.json holds durations in milliseconds by repo-relative path:
// `files` for any platform, and `platforms.<process.platform>` entries that win
// over it on that platform. Files with a duration are packed longest first,
// each into the shard with the least total so far (ties: the lower shard).
// Files without one are dealt round-robin by path after that, file i of them
// to shard (i mod shards) + 1. Every file lands in exactly one shard, and the
// split depends only on the file list, timings.json and the platform, so every
// shard of one CI job computes the same split.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TIMINGS_FILE = path.join(ROOT, "tests", "e2e", "timings.json");

// Every test file the runner would find, as sorted repo-relative paths.
export function listTestFiles(root = ROOT) {
  return fs.readdirSync(path.join(root, "tests", "e2e"), { recursive: true })
    .map(file => `tests/e2e/${String(file).split(path.sep).join("/")}`)
    .filter(file => file.endsWith(".test.js"))
    .sort(byPath);
}

const isDurations = value => value !== null && typeof value === "object" && !Array.isArray(value);
const durations = value => (isDurations(value)
  ? Object.fromEntries(Object.entries(value).filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0))
  : {});

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The committed durations for one platform. A missing or unreadable file means
// no durations, so every file is dealt round-robin.
export function readCommittedTimings(file = TIMINGS_FILE, platform = process.platform) {
  const parsed = readJson(file);
  if (!isDurations(parsed)) return {};
  return { ...durations(parsed.files), ...durations(isDurations(parsed.platforms) ? parsed.platforms[platform] : null) };
}

function byPath(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The files of every shard: an array of `shards` arrays.
export function assignShards(files, timings, shards) {
  if (!Number.isInteger(shards) || shards < 1) throw new Error(`${shards} is not a shard count`);
  const bins = Array.from({ length: shards }, () => ({ files: [], total: 0 }));
  const unique = [...new Set(files)].sort(byPath);
  const known = unique.filter(file => Object.hasOwn(timings, file))
    .sort((a, b) => timings[b] - timings[a] || byPath(a, b));
  const unknown = unique.filter(file => !Object.hasOwn(timings, file));
  for (const file of known) {
    let target = bins[0];
    for (const bin of bins) if (bin.total < target.total) target = bin;
    target.files.push(file);
    target.total += timings[file];
  }
  unknown.forEach((file, index) => bins[index % shards].files.push(file));
  return bins.map(bin => bin.files);
}

export function parseShardArgs(args, env = process.env) {
  const shard = Number(args[0] ?? env.SHARD);
  const shards = Number(args[1] ?? env.SHARDS);
  if (!(Number.isInteger(shards) && shards >= 1 && Number.isInteger(shard) && shard >= 1 && shard <= shards)) {
    throw new Error(`shard ${args[0] ?? env.SHARD} of ${args[1] ?? env.SHARDS} is not a shard`);
  }
  return { shard, shards };
}

// timings.json rebuilt from run summaries: per platform, each file's mean
// duration over the summaries; `files` takes each file's slowest platform.
// Platforms with no summary keep their committed entries.
export function timingsFromSummaries(summaries, previous = {}) {
  const samples = {};
  for (const summary of summaries) {
    if (!summary || typeof summary.platform !== "string" || !Array.isArray(summary.files)) continue;
    const platform = (samples[summary.platform] ??= {});
    for (const file of summary.files) {
      if (typeof file.label === "string" && Number.isFinite(file.durationMs)) (platform[file.label] ??= []).push(file.durationMs);
    }
  }
  const platforms = Object.fromEntries(Object.entries(isDurations(previous.platforms) ? previous.platforms : {})
    .map(([platform, entries]) => [platform, durations(entries)]));
  for (const [platform, labels] of Object.entries(samples)) {
    platforms[platform] = Object.fromEntries(Object.entries(labels)
      .map(([label, values]) => [label, Math.round(values.reduce((sum, ms) => sum + ms, 0) / values.length)]));
  }
  const files = {};
  for (const entries of Object.values(platforms)) {
    for (const [label, ms] of Object.entries(entries)) files[label] = Math.max(files[label] ?? 0, ms);
  }
  const sorted = entries => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => byPath(a, b)));
  return {
    about: previous.about ?? "E2E test file durations in ms for tests/shard.mjs and tests/run-e2e.mjs. Regenerate with node tests/shard.mjs --update-timings <report dir>...",
    files: sorted(files),
    platforms: Object.fromEntries(Object.entries(platforms).sort(([a], [b]) => byPath(a, b))
      .map(([platform, entries]) => [platform, sorted(entries)])),
  };
}

function summariesUnder(dirs) {
  const found = [];
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir, { recursive: true })) {
      if (path.basename(String(entry)) === "summary.json") found.push(readJson(path.join(dir, String(entry))));
    }
  }
  return found.filter(Boolean);
}

function invokedDirectly() {
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--update-timings") {
      const summaries = summariesUnder(args.slice(1));
      if (!summaries.length) throw new Error("no summary.json found under the given report directories");
      const next = timingsFromSummaries(summaries, readJson(TIMINGS_FILE) ?? {});
      fs.writeFileSync(TIMINGS_FILE, `${JSON.stringify(next, null, 2)}\n`);
      console.log(`wrote ${path.relative(ROOT, TIMINGS_FILE)} from ${summaries.length} summaries`);
    } else {
      const { shard, shards } = parseShardArgs(args);
      const files = assignShards(listTestFiles(), readCommittedTimings(), shards)[shard - 1];
      if (files.length) process.stdout.write(`${files.join("\n")}\n`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}
