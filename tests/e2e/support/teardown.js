import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { recordDiagnostic } from "./state.js";

const callbacks = [];
const skips = [];
const workspaceRoots = new Set();
let cleanupPromise = null;
let inFlight = null;
let shuttingDown = false;
let handlersInstalled = false;

const JOB_ACCOUNTING_INFORMATION = 1;
const JOB_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_LIMIT_KILL_ON_CLOSE = 0x2000;
// 64-bit layouts of JOBOBJECT_EXTENDED_LIMIT_INFORMATION and
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.
const JOB_LIMITS_SIZE = 144;
const JOB_LIMIT_FLAGS_OFFSET = 16;
const JOB_ACCOUNTING_SIZE = 48;
const JOB_ACTIVE_PROCESSES_OFFSET = 40;

let kernel32 = null;

// koffi is an optional dependency that exists for Windows; load it only here.
function jobApi() {
  if (kernel32) return kernel32;
  const koffi = createRequire(import.meta.url)("koffi");
  const library = koffi.load("kernel32.dll");
  const HANDLE = koffi.pointer("CCDM_E2E_HANDLE", koffi.opaque());
  kernel32 = {
    CloseHandle: library.func("__stdcall", "CloseHandle", "int", [HANDLE]),
    CreateEventW: library.func("__stdcall", "CreateEventW", HANDLE, ["void *", "int", "int", "str16"]),
    CreateJobObjectW: library.func("__stdcall", "CreateJobObjectW", HANDLE, ["void *", "str16"]),
    QueryInformationJobObject: library.func("__stdcall", "QueryInformationJobObject", "int",
      [HANDLE, "int", "void *", "uint32_t", "void *"]),
    SetEvent: library.func("__stdcall", "SetEvent", "int", [HANDLE]),
    SetInformationJobObject: library.func("__stdcall", "SetInformationJobObject", "int",
      [HANDLE, "int", "void *", "uint32_t"]),
    TerminateJobObject: library.func("__stdcall", "TerminateJobObject", "int", [HANDLE, "uint32_t"]),
  };
  return kernel32;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One job for everything a workspace's fixture launchers start. This process
// holds the only handle, so if the test file dies the kernel ends the tree. A
// process is in this job only because a launcher of this workspace put it there,
// which is the proof of ownership: no PID lookup, no command line.
export function createWorkspaceJob(fixtureDir, { launcherWaitMs, killWaitMs }) {
  const api = jobApi();
  const name = `Local\\ccdm-e2e-job-${process.pid}-${randomUUID()}`;
  const job = api.CreateJobObjectW(null, name);
  if (!job) throw new Error("CreateJobObjectW failed for a workspace job");
  const limits = Buffer.alloc(JOB_LIMITS_SIZE);
  limits.writeUInt32LE(JOB_LIMIT_KILL_ON_CLOSE, JOB_LIMIT_FLAGS_OFFSET);
  if (!api.SetInformationJobObject(job, JOB_EXTENDED_LIMIT_INFORMATION, limits, JOB_LIMITS_SIZE)) {
    api.CloseHandle(job);
    throw new Error("SetInformationJobObject failed for a workspace job");
  }
  const stopEvent = api.CreateEventW(null, 1, 0, `${name}-stop`);
  if (!stopEvent) {
    api.CloseHandle(job);
    throw new Error("CreateEventW failed for a workspace job");
  }
  const liveDir = path.join(fixtureDir, ".live");
  fs.mkdirSync(liveDir);
  fs.writeFileSync(path.join(fixtureDir, ".job"), `${name}\n`);

  const launchersRunning = () => {
    try {
      return fs.readdirSync(liveDir).length > 0;
    } catch {
      return false;
    }
  };
  const activeProcesses = () => {
    const accounting = Buffer.alloc(JOB_ACCOUNTING_SIZE);
    if (!api.QueryInformationJobObject(job, JOB_ACCOUNTING_INFORMATION, accounting, JOB_ACCOUNTING_SIZE, null)) return 0;
    return accounting.readUInt32LE(JOB_ACTIVE_PROCESSES_OFFSET);
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    api.CloseHandle(stopEvent);
    api.CloseHandle(job);
  };
  const waitWhile = async (condition, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (condition() && Date.now() < deadline) await pause(25);
  };

  let stopped = false;
  return {
    // Ctrl+Break through each running launcher, its grace period, then the kill.
    // Returns null when nothing was running, so the exit path stays synchronous.
    stop() {
      if (stopped) return null;
      stopped = true;
      api.SetEvent(stopEvent);
      if (!launchersRunning() && activeProcesses() === 0) {
        close();
        return null;
      }
      return (async () => {
        await waitWhile(launchersRunning, launcherWaitMs);
        if (!closed) api.TerminateJobObject(job, 1);
        await waitWhile(() => launchersRunning() || activeProcesses() > 0, killWaitMs);
        close();
      })();
    },
    terminateSync() {
      if (closed) return;
      stopped = true;
      api.SetEvent(stopEvent);
      api.TerminateJobObject(job, 1);
      close();
    },
  };
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const STATUS_INFO_LENGTH_MISMATCH = -1073741820; // 0xC0000004 as signed int32

let win32CmdApi = null;

function win32CommandLineApi() {
  if (win32CmdApi) return win32CmdApi;
  const koffi = createRequire(import.meta.url)("koffi");
  const k32 = koffi.load("kernel32.dll");
  const ntdll = koffi.load("ntdll.dll");
  const HANDLE = koffi.pointer("CCDM_E2E_CMD_HANDLE", koffi.opaque());
  const UnicodeString = koffi.struct({
    Length: "uint16_t",
    MaximumLength: "uint16_t",
    Buffer: "void *",
  });
  win32CmdApi = {
    koffi,
    UnicodeString,
    OpenProcess: k32.func("__stdcall", "OpenProcess", HANDLE, ["uint32_t", "int", "uint32_t"]),
    CloseHandle: k32.func("__stdcall", "CloseHandle", "int", [HANDLE]),
    NtQueryInformationProcess: ntdll.func("__stdcall", "NtQueryInformationProcess", "int32_t",
      [HANDLE, "int32_t", "void *", "uint32_t", koffi.out(koffi.pointer("uint32_t"))]),
  };
  return win32CmdApi;
}

function win32CommandLineOf(pid) {
  const api = win32CommandLineApi();
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return null;
  let mem = null;
  try {
    const needed = [0];
    const probe = api.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, null, 0, needed);
    if (probe !== STATUS_INFO_LENGTH_MISMATCH || !needed[0]) return null;
    mem = api.koffi.alloc("uint8_t", needed[0]);
    const status = api.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, mem, needed[0], needed);
    if (status < 0) return null;
    const header = api.koffi.decode(mem, api.UnicodeString);
    if (!header.Buffer || !header.Length) return null;
    const text = Buffer.from(api.koffi.decode(header.Buffer, "uint8_t", header.Length)).toString("utf16le").trim();
    return text || null;
  } finally {
    if (mem) api.koffi.free(mem);
    api.CloseHandle(handle);
  }
}

function windowsPowerShell() {
  // By absolute path, so nothing on PATH can stand in for it.
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell";
}

function commandLineLookup(pid) {
  if (process.platform === "win32") {
    // A WMI query by type name: Get-CimInstance must first find its module, which is slow with no module cache.
    const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8;foreach ($row in ([wmisearcher]'SELECT CommandLine FROM Win32_Process WHERE ProcessId=${pid}').Get()) { $row.CommandLine }`;
    return [windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script]];
  }
  return [fs.existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-ww", "-o", "command=", "-p", String(pid)]];
}

// The command line of a running process, or null when it has gone or cannot be read.
function commandLineOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    try {
      return win32CommandLineOf(pid);
    } catch {
      // Fall back to WMI below if koffi cannot be loaded.
    }
  }
  const [command, args] = commandLineLookup(pid);
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 15000, windowsHide: true });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function writeTeardownLog(message) {
  try {
    process.stderr.write(message);
  } catch {
    // Broken stderr pipe during shutdown must not abort teardown.
  }
}

function commandLineHasMarker(commandLine, markers) {
  if (!commandLine) return false;
  for (const marker of markers) {
    if (!marker) continue;
    let index = commandLine.indexOf(marker);
    while (index >= 0) {
      const before = index === 0 ? "" : commandLine[index - 1];
      const after = index + marker.length >= commandLine.length ? "" : commandLine[index + marker.length];
      const leftOk = before === "" || /[\s'"=:]/.test(before);
      const rightOk = after === "" || /[\s'"/\\:]/.test(after);
      if (leftOk && rightOk) return true;
      index = commandLine.indexOf(marker, index + 1);
    }
  }
  return false;
}

// On POSIX, finds live processes (excluding this process and its parent) whose
// command line holds this workspace's exact tmpRoot path (or its realpath).
export function workspaceLivePids(marker, realMarker = null) {
  if (process.platform === "win32" || !marker) return [];
  const markers = [...new Set([marker, realMarker].filter(Boolean))];
  const ps = fs.existsSync("/bin/ps") ? "/bin/ps" : "ps";
  const result = spawnSync(ps, ["-axww", "-o", "pid=,pgid=,command="], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) return [];
  const matches = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    const command = match[3];
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pid === process.ppid) continue;
    if (commandLineHasMarker(command, markers)) {
      matches.push({ pid, pgid, command });
    }
  }
  return matches;
}

// PIDs read from state may have been reused by an unrelated process, so a
// recorded PID is signalled only when its command line holds the workspace's
// marker (its tmpRoot path). A live process that fails the check is logged.
export function workspaceOwnsPid(pid, marker) {
  if (!isRunning(pid)) return false;
  const commandLine = commandLineOf(pid);
  if (commandLine?.includes(marker)) return true;
  if (isRunning(pid)) {
    skips.push({ marker, pid });
    writeTeardownLog(`ccdm-e2e-teardown skipped pid ${pid}: its command line does not hold ${marker}\n`);
  }
  return false;
}

// Recorded PIDs the harness refused to signal, oldest first.
export function teardownSkips() {
  return [...skips];
}

export function registerWorkspaceRoot(tmpRoot) {
  if (tmpRoot) workspaceRoots.add(path.resolve(tmpRoot));
}

function findRegisteredWorkspaceRoot(targetPath) {
  if (!targetPath) return null;
  const resolved = path.resolve(targetPath);
  for (const root of workspaceRoots) {
    if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) return root;
  }
  return null;
}

export function registerTeardownCallback(fn, syncFn = null) {
  callbacks.push({ fn, syncFn });
}

async function runCleanup(options = {}) {
  const failures = [];
  while (callbacks.length > 0) {
    const entry = callbacks.pop();
    inFlight = entry;
    try {
      await entry.fn();
    } catch (error) {
      failures.push({
        message: error.message,
        stack: error.stack,
      });
    } finally {
      inFlight = null;
    }
  }
  let wroteDiagnostics = false;
  for (const failure of failures) {
    try {
      recordDiagnostic("cleanupFailures", failure, { stateDir: options.stateDir });
      wroteDiagnostics = true;
    } catch {
      // Cleanup must continue even if diagnostics cannot be written.
    }
  }
  // Recording cleanupFailures after workspace removal recreates options.stateDir
  // so the caller can assert on it; queue a follow-up removal for the next cleanup/exit.
  if (wroteDiagnostics && options.stateDir && process.env.CCDM_E2E_KEEP_FAILED !== "1") {
    const recreatedRoot = findRegisteredWorkspaceRoot(options.stateDir);
    if (recreatedRoot) {
      registerTeardownCallback(() => {
        if (fs.existsSync(recreatedRoot)) fs.rmSync(recreatedRoot, { force: true, recursive: true });
      });
    }
  }
  if (options.tmpRoot && fs.existsSync(options.tmpRoot)) {
    fs.rmSync(options.tmpRoot, { force: true, recursive: true });
  }
}

export async function cleanup(options = {}) {
  while (cleanupPromise) {
    await cleanupPromise;
    if (callbacks.length === 0 && !options.tmpRoot) return;
  }
  cleanupPromise = runCleanup(options);
  try {
    await cleanupPromise;
  } finally {
    cleanupPromise = null;
  }
}

function syncCleanup() {
  if (inFlight) {
    const current = inFlight;
    inFlight = null;
    try {
      current.syncFn?.();
    } catch {
      // Best-effort synchronous cleanup — swallow errors.
    }
  }
  while (callbacks.length > 0) {
    const entry = callbacks.pop();
    try {
      (entry.syncFn ?? entry.fn)();
    } catch {
      // Best-effort synchronous cleanup — swallow errors.
    }
  }
}

function installHandlers() {
  if (handlersInstalled) {
    return;
  }
  handlersInstalled = true;
  // When `node --test` receives SIGINT/SIGTERM, the parent test runner exits
  // immediately and closes this child's stdout/stderr pipes while teardown runs.
  // Swallowing EPIPE prevents a broken pipe from crashing cleanup mid-flight.
  for (const stream of [process.stdout, process.stderr]) {
    stream?.on("error", (error) => {
      if (error?.code === "EPIPE" || (shuttingDown && error?.code === "ERR_STREAM_DESTROYED")) return;
      throw error;
    });
  }
  const onUncaughtException = (error) => {
    if (shuttingDown) return;
    process.off("uncaughtException", onUncaughtException);
    syncCleanup();
    process.exitCode = 1;
    throw error;
  };
  const onUnhandledRejection = (error) => {
    if (shuttingDown) return;
    process.off("unhandledRejection", onUnhandledRejection);
    syncCleanup();
    process.exitCode = 1;
    throw error;
  };
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);
  const onSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void cleanup().finally(() => {
      if (process.platform === "win32") {
        process.exit(signal === "SIGINT" ? 130 : 143);
      }
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  };
  const shutdownSignals = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  for (const signal of shutdownSignals) {
    process.on(signal, () => onSignal(signal));
  }
  process.once("exit", () => {
    syncCleanup();
  });
}

installHandlers();
