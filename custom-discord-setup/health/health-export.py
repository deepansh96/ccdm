#!/usr/bin/env python3
"""Laptop health collector for the HealthPanel BetterDiscord plugin.

One run gathers the metrics, appends them to a rolling 30-minute history and
atomically writes health.json. Meant to run every 15 s from a LaunchAgent with
`/usr/bin/python3 -I health-export.py` (system Python 3.9, standard library only).
No sudo, no powermetrics, nothing that asks for permissions. Slow facts (model,
battery condition, core layout) are cached for 10 minutes.

Output path: --out PATH, else $HEALTH_JSON, else health.json next to this file.
Run state (previous counters, history, slow cache) lives in .health-state.json
in the same folder as the output.

Every metric block has "available": true/false and, when false, a "reason".
A failing source never stops the run.
"""
import ctypes
import json
import os
import plistlib
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

VERSION = 1
HISTORY_S = 30 * 60       # keep 30 minutes of history
MAX_POINTS = 130          # 30 min at 15 s = 120; thin out beyond this
SLOW_S = 10 * 60          # refresh cached facts at most this often
MAX_GAP_S = 120           # counters older than this are not used for rates
TOP_N = 5
THERMAL_LEVELS = {0: "nominal", 1: "moderate", 2: "heavy", 3: "trapping", 4: "sleeping"}
PRESSURE_LEVELS = {1: "normal", 2: "warning", 4: "critical"}

T0_WALL = time.time()
T0_CPU = time.process_time()


# ---- small helpers ------------------------------------------------------------

def sh(args, timeout=5):
    """Runs a command with an absolute path and returns stdout bytes; raises on failure."""
    proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if proc.returncode != 0 and not proc.stdout:
        raise RuntimeError("%s exited %d" % (os.path.basename(args[0]), proc.returncode))
    return proc.stdout


def plist_cmd(args):
    out = sh(args)
    if not out.strip():
        return None
    return plistlib.loads(out)


def signed(value):
    """ioreg prints some negative numbers as unsigned 64-bit."""
    if isinstance(value, int) and value >= 2 ** 63:
        return value - 2 ** 64
    return value


def unavailable(reason):
    return {"available": False, "reason": str(reason)[:200]}


def guard(name, func, *args):
    try:
        return func(*args)
    except Exception as error:  # a missing metric must never stop the run
        return unavailable("%s: %s" % (type(error).__name__, error))


def r1(value):
    return None if value is None else round(float(value), 1)


def libsystem():
    return ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)


# ---- slow, cached facts -------------------------------------------------------

def slow_facts():
    facts = {"fetched_at": time.time()}
    try:
        hw = json.loads(sh(["/usr/sbin/system_profiler", "SPHardwareDataType", "-json"], timeout=10))
        item = (hw.get("SPHardwareDataType") or [{}])[0]
        facts["model_name"] = item.get("machine_name")
        facts["model_id"] = item.get("machine_model")
        facts["chip"] = item.get("chip_type")
    except Exception as error:
        facts["model_error"] = str(error)[:120]
    try:
        power = json.loads(sh(["/usr/sbin/system_profiler", "SPPowerDataType", "-json"], timeout=10))
        for item in power.get("SPPowerDataType") or []:
            health = (item.get("sppower_battery_health_info") or {})
            if health:
                condition = health.get("sppower_battery_health")
                facts["battery_condition"] = {"Good": "Normal"}.get(condition, condition)  # System Settings says "Normal"
                cap = health.get("sppower_battery_health_maximum_capacity")
                if isinstance(cap, str) and cap.rstrip("%").isdigit():
                    facts["battery_max_capacity"] = int(cap.rstrip("%"))
                facts["battery_cycles"] = health.get("sppower_battery_cycle_count")
    except Exception as error:
        facts["battery_error"] = str(error)[:120]
    try:
        tree = plist_cmd(["/usr/sbin/ioreg", "-p", "IODeviceTree", "-c", "IOPlatformDevice", "-k", "cluster-type", "-d", "4", "-w0", "-a"])
        clusters = {}

        def walk(node):
            if isinstance(node, list):
                for child in node:
                    walk(child)
            elif isinstance(node, dict):
                if "cluster-type" in node:
                    cpu_id = node.get("logical-cpu-id", node.get("cpu-id"))
                    kind = bytes(node["cluster-type"]).strip(b"\0").decode("ascii", "replace")
                    if isinstance(cpu_id, int):
                        clusters[cpu_id] = kind
                walk(node.get("IORegistryEntryChildren", []))
        walk(tree)
        if clusters:
            facts["clusters"] = [clusters.get(i, "?") for i in range(max(clusters) + 1)]
    except Exception as error:
        facts["cluster_error"] = str(error)[:120]
    try:
        text = sh(["/usr/sbin/sysctl", "hw.ncpu", "hw.perflevel0.logicalcpu", "hw.perflevel1.logicalcpu",
                   "hw.perflevel0.name", "hw.perflevel1.name", "hw.memsize", "hw.model"]).decode()
        values = dict(line.split(": ", 1) for line in text.splitlines() if ": " in line)
        facts["ncpu"] = int(values.get("hw.ncpu", 0)) or os.cpu_count()
        facts["memsize"] = int(values.get("hw.memsize", 0)) or None
        levels = {}
        for i in (0, 1):
            name = values.get("hw.perflevel%d.name" % i)
            count = values.get("hw.perflevel%d.logicalcpu" % i)
            if name and count:
                levels[name] = int(count)
        facts["perf_cores"] = levels.get("Performance")
        facts["eff_cores"] = levels.get("Efficiency")
        facts.setdefault("model_id", values.get("hw.model"))
    except Exception as error:
        facts["sysctl_error"] = str(error)[:120]
    return facts


# ---- CPU ----------------------------------------------------------------------

def core_ticks():
    """Per-core cumulative (busy, total) ticks from host_processor_info."""
    lib = libsystem()
    lib.mach_host_self.restype = ctypes.c_uint32
    host = lib.mach_host_self()
    ncpu = ctypes.c_uint32(0)
    info = ctypes.POINTER(ctypes.c_int32)()
    count = ctypes.c_uint32(0)
    result = lib.host_processor_info(host, 2, ctypes.byref(ncpu), ctypes.byref(info), ctypes.byref(count))  # PROCESSOR_CPU_LOAD_INFO
    if result != 0:
        raise RuntimeError("host_processor_info returned %d" % result)
    ticks = []
    for i in range(ncpu.value):
        user, system, idle, nice = (info[i * 4 + j] & 0xFFFFFFFF for j in range(4))
        ticks.append([user + system + nice, user + system + nice + idle])
    task = ctypes.c_uint32.in_dll(lib, "mach_task_self_")
    lib.vm_deallocate(task, ctypes.cast(info, ctypes.c_void_p), ctypes.c_size_t(count.value * 4))
    return ticks


def cpu_block(state, facts, now):
    ticks = core_ticks()
    prev = state.get("cpu_ticks")
    prev_t = state.get("cpu_ticks_at", 0)
    sample_s = now - prev_t
    if not prev or len(prev) != len(ticks) or not (0 < sample_s <= MAX_GAP_S):
        time.sleep(0.25)  # no usable previous sample (first run or after sleep): take a short one now
        prev, ticks, sample_s = ticks, core_ticks(), 0.25
        now = time.time()
    state["cpu_ticks"], state["cpu_ticks_at"] = ticks, now

    def pct(indexes):
        busy = total = 0
        for i in indexes:
            busy += (ticks[i][0] - prev[i][0]) % 2 ** 32
            total += (ticks[i][1] - prev[i][1]) % 2 ** 32
        return round(100.0 * busy / total, 1) if total else None
    clusters = facts.get("clusters") or []
    if len(clusters) != len(ticks):
        clusters = []
    p_idx = [i for i, kind in enumerate(clusters) if kind == "P"]
    e_idx = [i for i, kind in enumerate(clusters) if kind == "E"]
    load = os.getloadavg()
    return {
        "available": True,
        "percent": pct(range(len(ticks))),
        "p_percent": pct(p_idx) if p_idx else None,
        "e_percent": pct(e_idx) if e_idx else None,
        "cores": len(ticks),
        "p_cores": len(p_idx) or facts.get("perf_cores"),
        "e_cores": len(e_idx) or facts.get("eff_cores"),
        "load": [round(v, 2) for v in load],
        "sample_s": round(sample_s, 1),
    }


# ---- memory -------------------------------------------------------------------

def size_mb(text):
    match = re.match(r"([\d.]+)([KMGT]?)", text)
    if not match:
        return None
    return float(match.group(1)) * {"": 1 / 2 ** 20, "K": 1 / 1024, "M": 1, "G": 1024, "T": 2 ** 20}[match.group(2)]


def memory_block(state, facts, now):
    text = sh(["/usr/bin/vm_stat"]).decode()
    page = int(re.search(r"page size of (\d+) bytes", text).group(1))
    counts = {}
    for line in text.splitlines()[1:]:
        if ":" in line:
            key, value = line.rsplit(":", 1)
            value = value.strip().rstrip(".")
            if value.isdigit():
                counts[key.strip().strip('"')] = int(value)
    sysctl = sh(["/usr/sbin/sysctl", "vm.swapusage", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level"]).decode()
    values = dict(line.split(": ", 1) for line in sysctl.splitlines() if ": " in line)
    swap = dict(re.findall(r"(total|used|free) = ([\d.]+[KMGT]?)", values.get("vm.swapusage", "")))
    level = int(values.get("kern.memorystatus_vm_pressure_level", "0") or 0)
    total = facts.get("memsize") or int(sh(["/usr/sbin/sysctl", "-n", "hw.memsize"]).strip())
    mb = lambda pages: pages * page / 2 ** 20
    app = mb(counts.get("Anonymous pages", 0) - counts.get("Pages purgeable", 0))
    wired = mb(counts.get("Pages wired down", 0))
    compressed = mb(counts.get("Pages occupied by compressor", 0))
    cached = mb(counts.get("File-backed pages", 0) + counts.get("Pages purgeable", 0))
    used = app + wired + compressed  # Activity Monitor's "Memory Used"
    swap_used = size_mb(swap["used"]) if "used" in swap else None
    swap_total = size_mb(swap["total"]) if "total" in swap else None
    # Swap traffic per second, from vm_stat's cumulative counters.
    rates = {"swapins_per_s": None, "swapouts_per_s": None}
    prev = state.get("vm_counts")
    dt = now - state.get("vm_counts_at", 0)
    cur = {"Swapins": counts.get("Swapins"), "Swapouts": counts.get("Swapouts")}
    if prev and 0 < dt <= MAX_GAP_S:
        for key, out in (("Swapins", "swapins_per_s"), ("Swapouts", "swapouts_per_s")):
            if cur[key] is not None and prev.get(key) is not None and cur[key] >= prev[key]:
                rates[out] = round((cur[key] - prev[key]) * page / 2 ** 20 / dt, 2)  # MB/s
    state["vm_counts"], state["vm_counts_at"] = cur, now
    block = {
        "available": True,
        "total_mb": round(total / 2 ** 20),
        "used_mb": round(used),
        "app_mb": round(app),
        "wired_mb": round(wired),
        "compressed_mb": round(compressed),
        "cached_mb": round(cached),
        "used_percent": round(100.0 * used / (total / 2 ** 20), 1),
        "swap_used_mb": r1(swap_used),
        "swap_total_mb": r1(swap_total),
        "pressure": PRESSURE_LEVELS.get(level, "unknown"),
        "pressure_level": level,
        "free_percent": int(values["kern.memorystatus_level"]) if values.get("kern.memorystatus_level", "").strip().isdigit() else None,
    }
    block.update(rates)
    return block


# ---- disk ---------------------------------------------------------------------

def disk_block():
    for path in ("/System/Volumes/Data", "/"):
        try:
            st = os.statvfs(path)
        except OSError:
            continue
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        return {"available": True, "path": path, "total_gb": round(total / 1e9, 1), "free_gb": round(free / 1e9, 1),
                "used_percent": round(100.0 * (total - free) / total, 1) if total else None}
    return unavailable("statvfs failed for / and /System/Volumes/Data")


# ---- battery and power --------------------------------------------------------

def battery_block(facts):
    data = plist_cmd(["/usr/sbin/ioreg", "-r", "-n", "AppleSmartBattery", "-a"])
    if not data:
        return unavailable("no AppleSmartBattery in the IO registry (no battery)")
    bat = data[0]
    if not bat.get("BatteryInstalled", True):
        return unavailable("battery not installed")
    try:
        pack = (plist_cmd(["/usr/sbin/ioreg", "-r", "-c", "AppleSmartBatteryPack", "-a"]) or [{}])[0].get("BatteryData", {})
    except Exception:
        pack = {}
    max_cap = bat.get("MaxCapacity") or 100
    current = bat.get("CurrentCapacity")
    percent = current if max_cap == 100 else round(100.0 * current / max_cap) if current is not None else None
    on_ac = bool(bat.get("ExternalConnected"))
    charging = bool(bat.get("IsCharging"))
    full = bool(bat.get("FullyCharged"))
    valid = lambda v: isinstance(v, int) and 0 < v < 65535
    minutes_left = minutes_to_full = None
    if not on_ac:
        minutes_left = next((v for v in (bat.get("TimeRemaining"), bat.get("AvgTimeToEmpty")) if valid(v)), None)
    elif charging:
        minutes_to_full = next((v for v in (bat.get("AvgTimeToFull"),) if valid(v)), None)
    # Power: on AC the adapter telemetry gives what the whole system draws (verified = adapter V x I);
    # on battery use the battery's own voltage x current.
    telemetry = bat.get("PowerTelemetryData") or {}
    system_w = None
    amps = signed(bat.get("InstantAmperage", bat.get("Amperage")))
    volts = bat.get("Voltage")
    if on_ac and isinstance(telemetry.get("SystemPowerIn"), int) and telemetry["SystemPowerIn"] > 0:
        system_w = telemetry["SystemPowerIn"] / 1000.0
    elif not on_ac and isinstance(amps, int) and amps < 0 and isinstance(volts, int):
        system_w = -amps * volts / 1e6
    design = pack.get("DesignCapacity") or (bat.get("BatteryData") or {}).get("DesignCapacity")
    nominal = pack.get("NominalChargeCapacity") or (bat.get("BatteryData") or {}).get("NominalChargeCapacity")
    derived_cap = int(100 * nominal / design) if design and nominal else None  # matches System Settings (97% here)
    temp = pack.get("Temperature")
    adapter = bat.get("AdapterDetails") or {}
    return {
        "available": True,
        "percent": percent,
        "on_ac": on_ac,
        "charging": charging,
        "full": full,
        "minutes_left": minutes_left,
        "minutes_to_full": minutes_to_full,
        "cycle_count": facts.get("battery_cycles") or pack.get("CycleCount") or bat.get("CycleCount"),
        "design_cycles": bat.get("DesignCycleCount9C"),
        "max_capacity": facts.get("battery_max_capacity") or derived_cap,
        "condition": facts.get("battery_condition") or ("Service Recommended" if derived_cap is not None and derived_cap < 80 else "Normal" if derived_cap else None),
        "temperature_c": round(temp / 100.0, 1) if isinstance(temp, int) and 0 < temp < 8000 else None,
        "power_w": r1(system_w),
        "adapter_w": adapter.get("Watts") if on_ac else None,
        "adapter_name": adapter.get("Name") if on_ac else None,
        "power_mode": power_mode(),
    }


def power_mode():
    """Energy mode for the current power source from `pmset -g`: automatic, low power or high power."""
    try:
        match = re.search(r"^\s*powermode\s+(\d)", sh(["/usr/bin/pmset", "-g"]).decode(), re.M)
        return {0: "automatic", 1: "low power", 2: "high power"}.get(int(match.group(1))) if match else None
    except Exception:
        return None


# ---- thermal ------------------------------------------------------------------

def thermal_pressure():
    lib = libsystem()
    token = ctypes.c_int(0)
    if lib.notify_register_check(b"com.apple.system.thermalpressurelevel", ctypes.byref(token)) != 0:
        raise RuntimeError("notify_register_check failed")
    value = ctypes.c_uint64(0)
    status = lib.notify_get_state(token, ctypes.byref(value))
    lib.notify_cancel(token)
    if status != 0:
        raise RuntimeError("notify_get_state failed")
    return int(value.value)


def hid_temperatures():
    """Reads the SoC's own temperature sensors through the IOHID event system (no root needed).
    Returns {product name: [celsius, ...]}."""
    cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    iok = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/IOKit.framework/IOKit")
    vp = ctypes.c_void_p
    cf.CFStringCreateWithCString.restype = vp
    cf.CFStringCreateWithCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFNumberCreate.restype = vp
    cf.CFNumberCreate.argtypes = [vp, ctypes.c_int, vp]
    cf.CFDictionaryCreate.restype = vp
    cf.CFDictionaryCreate.argtypes = [vp, vp, vp, ctypes.c_long, vp, vp]
    cf.CFArrayGetCount.restype = ctypes.c_long
    cf.CFArrayGetCount.argtypes = [vp]
    cf.CFArrayGetValueAtIndex.restype = vp
    cf.CFArrayGetValueAtIndex.argtypes = [vp, ctypes.c_long]
    cf.CFStringGetCString.restype = ctypes.c_bool
    cf.CFStringGetCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
    cf.CFRelease.argtypes = [vp]
    iok.IOHIDEventSystemClientCreate.restype = vp
    iok.IOHIDEventSystemClientCreate.argtypes = [vp]
    iok.IOHIDEventSystemClientSetMatching.argtypes = [vp, vp]
    iok.IOHIDEventSystemClientCopyServices.restype = vp
    iok.IOHIDEventSystemClientCopyServices.argtypes = [vp]
    iok.IOHIDServiceClientCopyProperty.restype = vp
    iok.IOHIDServiceClientCopyProperty.argtypes = [vp, vp]
    iok.IOHIDServiceClientCopyEvent.restype = vp
    iok.IOHIDServiceClientCopyEvent.argtypes = [vp, ctypes.c_int64, ctypes.c_int32, ctypes.c_int64]
    iok.IOHIDEventGetFloatValue.restype = ctypes.c_double
    iok.IOHIDEventGetFloatValue.argtypes = [vp, ctypes.c_int32]
    utf8 = 0x08000100

    def cfstr(text):
        return cf.CFStringCreateWithCString(None, text.encode(), utf8)

    def cfint(number):
        value = ctypes.c_int32(number)
        return cf.CFNumberCreate(None, 3, ctypes.byref(value))  # kCFNumberSInt32Type
    keys = (vp * 2)(cfstr("PrimaryUsagePage"), cfstr("PrimaryUsage"))
    vals = (vp * 2)(cfint(0xFF00), cfint(5))  # Apple vendor page, temperature sensor
    kcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")
    vcb = ctypes.c_void_p.in_dll(cf, "kCFTypeDictionaryValueCallBacks")
    match = cf.CFDictionaryCreate(None, keys, vals, 2, ctypes.addressof(kcb), ctypes.addressof(vcb))
    client = iok.IOHIDEventSystemClientCreate(None)
    if not client:
        raise RuntimeError("IOHIDEventSystemClientCreate returned NULL")
    iok.IOHIDEventSystemClientSetMatching(client, match)
    services = iok.IOHIDEventSystemClientCopyServices(client)
    if not services:
        raise RuntimeError("no temperature sensors visible")
    product = cfstr("Product")
    buf = ctypes.create_string_buffer(128)
    readings = {}
    for i in range(cf.CFArrayGetCount(services)):
        service = cf.CFArrayGetValueAtIndex(services, i)
        name_ref = iok.IOHIDServiceClientCopyProperty(service, product)
        name = buf.value.decode("utf-8", "replace") if name_ref and cf.CFStringGetCString(name_ref, buf, 128, utf8) else "?"
        if name_ref:
            cf.CFRelease(name_ref)
        event = iok.IOHIDServiceClientCopyEvent(service, 15, 0, 0)  # kIOHIDEventTypeTemperature
        if event:
            value = iok.IOHIDEventGetFloatValue(event, 15 << 16)
            cf.CFRelease(event)
            if 0 < value < 150:  # some sensors (PMU tdev*) report nonsense such as -9200
                readings.setdefault(name, []).append(value)
    for ref in (services, client, match, product, keys[0], keys[1], vals[0], vals[1]):
        cf.CFRelease(ref)
    return readings


def thermal_block(state, out_dir):
    block = {"available": True}
    try:
        level = thermal_pressure()
        block["pressure_level"] = level
        block["pressure"] = THERMAL_LEVELS.get(level, "unknown")
    except Exception as error:
        block["pressure"] = None
        block["pressure_reason"] = str(error)[:120]
    # The sensor read goes through private IOKit calls. If a previous run died inside it, the marker
    # file is still there: skip sensors for 10 minutes instead of crashing every run.
    marker = os.path.join(out_dir, ".health-hid-inprogress")
    if os.path.exists(marker) and time.time() - os.path.getmtime(marker) < SLOW_S:
        block["temp_reason"] = "temperature read crashed on an earlier run; retrying after 10 minutes"
        readings = None
    else:
        try:
            with open(marker, "w"):
                pass
            readings = hid_temperatures()
        except Exception as error:
            readings = None
            block["temp_reason"] = "sensor read failed: %s" % str(error)[:120]
        finally:
            try:
                os.remove(marker)
            except OSError:
                pass
    if readings is not None:
        die = [v for name, values in readings.items() if name.startswith("PMU tdie") for v in values]
        ssd = [v for name, values in readings.items() if name.startswith("NAND") for v in values]
        if die:
            block["soc_max_c"] = r1(max(die))
            block["soc_avg_c"] = r1(sum(die) / len(die))
            block["soc_sensors"] = len(die)
        else:
            block["temp_reason"] = "no SoC die sensors (PMU tdie*) found"
        block["ssd_c"] = r1(max(ssd)) if ssd else None
    if block.get("pressure") is None and block.get("soc_max_c") is None:
        return unavailable("thermal pressure and temperature sensors both unavailable")
    return block


# ---- GPU ----------------------------------------------------------------------

def gpu_block():
    data = plist_cmd(["/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-d", "1", "-a"])
    for item in data or []:
        stats = item.get("PerformanceStatistics") or {}
        if "Device Utilization %" in stats:
            return {"available": True, "percent": stats.get("Device Utilization %"),
                    "renderer_percent": stats.get("Renderer Utilization %"), "tiler_percent": stats.get("Tiler Utilization %"),
                    "memory_mb": round(stats["In use system memory"] / 2 ** 20) if isinstance(stats.get("In use system memory"), int) else None}
    return unavailable("no IOAccelerator PerformanceStatistics")


# ---- network ------------------------------------------------------------------

def network_block(state, now):
    text = sh(["/usr/sbin/netstat", "-ibn"]).decode("utf-8", "replace")
    rx = tx = 0
    names = []
    for line in text.splitlines()[1:]:
        fields = line.split()
        if len(fields) < 8 or "<Link#" not in line:
            continue
        name = fields[0].rstrip("*")
        if not re.match(r"^en\d+$", name):  # physical Wi-Fi / Ethernet; skips lo, utun (VPN), awdl, bridge (double counts)
            continue
        try:
            ibytes, obytes = int(fields[-5]), int(fields[-2])
        except ValueError:
            continue
        if ibytes or obytes:
            names.append(name)
        rx += ibytes
        tx += obytes
    prev = state.get("net")
    state["net"] = {"rx": rx, "tx": tx, "at": now}
    block = {"available": True, "interfaces": names, "rx_bps": None, "tx_bps": None}
    if prev and 0 < now - prev["at"] <= MAX_GAP_S and rx >= prev["rx"] and tx >= prev["tx"]:
        dt = now - prev["at"]
        block["rx_bps"] = round((rx - prev["rx"]) / dt)
        block["tx_bps"] = round((tx - prev["tx"]) / dt)
    else:
        block["reason"] = "first sample; rates appear on the next run"
    return block


# ---- processes ----------------------------------------------------------------

def cpu_seconds(text):
    days = 0
    if "-" in text:
        day_text, text = text.split("-", 1)
        days = int(day_text)
    parts = text.split(":")
    seconds = float(parts[-1])
    if len(parts) >= 2:
        seconds += int(parts[-2]) * 60
    if len(parts) >= 3:
        seconds += int(parts[-3]) * 3600
    return days * 86400 + seconds


def app_name(command):
    """'/Applications/Discord.app/Contents/Frameworks/Discord Helper (Renderer).app/...' -> 'Discord'."""
    match = re.search(r"/([^/]+)\.app/", command + "/")
    if match:
        return match.group(1)
    return os.path.basename(command) or command


def footprints(pids):
    """Physical footprint (what Activity Monitor calls Memory) per pid, where readable without root."""
    lib = libsystem()
    buf = (ctypes.c_uint64 * 40)()
    out = {}
    for pid in pids:
        if lib.proc_pid_rusage(pid, 2, ctypes.byref(buf)) == 0:  # RUSAGE_INFO_V2
            out[pid] = buf[9]  # uuid (2 words), user, system, idle wakeups, interrupt wakeups, pageins, wired, resident, phys_footprint
    return out


def process_block(state, now):
    text = sh(["/bin/ps", "-Axo", "pid=,ppid=,time=,rss=,pcpu=,comm="]).decode("utf-8", "replace")
    me, parent = os.getpid(), os.getppid()
    procs = []
    for line in text.splitlines():
        fields = line.split(None, 5)
        if len(fields) < 6:
            continue
        try:
            pid, ppid = int(fields[0]), int(fields[1])
            procs.append({"pid": pid, "ppid": ppid, "cpu_s": cpu_seconds(fields[2]), "rss": int(fields[3]) * 1024,
                          "pcpu": float(fields[4]), "comm": fields[5]})
        except ValueError:
            continue
    # Leave the collector out: itself, its children (ps) and the /usr/bin/python3 shim that may have launched it.
    procs = [p for p in procs if p["pid"] != me and p["ppid"] != me and not (p["pid"] == parent and "ython" in p["comm"])]
    try:
        foot = footprints([p["pid"] for p in procs])
    except Exception:
        foot = {}
    prev = state.get("proc_times") or {}
    dt = now - state.get("proc_times_at", 0)
    use_delta = bool(prev) and 0 < dt <= MAX_GAP_S
    groups = {}
    for p in procs:
        before = prev.get(str(p["pid"]))
        if use_delta and before is not None and p["cpu_s"] >= before:
            cpu = 100.0 * (p["cpu_s"] - before) / dt
        elif use_delta and before is None:
            cpu = min(p["pcpu"], 100.0 * p["cpu_s"] / dt)  # started since the last run
        else:
            cpu = p["pcpu"]  # no usable previous run: ps's own decaying average
        mem = foot.get(p["pid"], p["rss"])
        name = "kernel_task" if p["pid"] == 0 else app_name(p["comm"])
        group = groups.setdefault(name, {"name": name, "count": 0, "cpu": 0.0, "mem": 0, "top_pid": p["pid"], "top_cpu": -1})
        group["count"] += 1
        group["cpu"] += cpu
        group["mem"] += mem
        if cpu > group["top_cpu"]:
            group["top_cpu"], group["top_pid"] = cpu, p["pid"]
    state["proc_times"] = {str(p["pid"]): round(p["cpu_s"], 2) for p in procs}
    state["proc_times_at"] = now
    rows = list(groups.values())
    shape = lambda g: {"name": g["name"], "count": g["count"], "cpu": round(g["cpu"], 1), "mem_mb": round(g["mem"] / 2 ** 20)}
    return {
        "available": True,
        "method": "delta" if use_delta else "ps-average",
        "sample_s": round(dt, 1) if use_delta else None,
        "count": len(procs),
        "footprint_readable": len(foot),
        "top_cpu": [shape(g) for g in sorted(rows, key=lambda g: -g["cpu"])[:TOP_N]],
        "top_mem": [shape(g) for g in sorted(rows, key=lambda g: -g["mem"])[:TOP_N]],
    }


# ---- history ------------------------------------------------------------------

SERIES = ("cpu", "mem", "gpu", "soc", "swap", "rx", "tx", "batt", "power")


def update_history(state, now, sample):
    hist = state.get("history") or {}
    times = hist.get("t") or []
    if times and now < times[-1]:  # clock went backwards: start again
        hist, times = {}, []
    count = len(times)
    hist["t"] = times + [round(now)]
    for key in SERIES:
        series = (hist.get(key) or [])[-count:] if count else []
        series = [None] * (count - len(series)) + series  # keep aligned if a key was added later
        series.append(sample.get(key))
        hist[key] = series
    keep = [i for i, t in enumerate(hist["t"]) if now - t <= HISTORY_S]
    for key in ("t",) + SERIES:
        hist[key] = [hist[key][i] for i in keep]
    while len(hist["t"]) > MAX_POINTS:  # thin the older half
        half = len(hist["t"]) // 2
        drop = set(range(1, half, 2))
        for key in ("t",) + SERIES:
            hist[key] = [v for i, v in enumerate(hist[key]) if i not in drop]
    state["history"] = hist
    return hist


# ---- main ---------------------------------------------------------------------

def output_path():
    args = sys.argv[1:]
    if "--out" in args:
        return os.path.abspath(args[args.index("--out") + 1])
    if os.environ.get("HEALTH_JSON"):
        return os.path.abspath(os.environ["HEALTH_JSON"])
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "health.json")


def write_json(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".health-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as handle:
            json.dump(data, handle, separators=(",", ":"))
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def main():
    out = output_path()
    out_dir = os.path.dirname(out)
    os.makedirs(out_dir, exist_ok=True)
    state_path = os.path.join(out_dir, ".health-state.json")
    try:
        with open(state_path) as handle:
            state = json.load(handle)
        if not isinstance(state, dict):
            state = {}
    except (OSError, ValueError):
        state = {}
    now = time.time()
    facts = state.get("slow") or {}
    if not facts or now - facts.get("fetched_at", 0) > SLOW_S or now < facts.get("fetched_at", 0):
        facts = guard("slow", slow_facts)
        if facts.get("available") is False:
            facts = {"fetched_at": now}
        state["slow"] = facts

    cpu = guard("cpu", cpu_block, state, facts, now)
    memory = guard("memory", memory_block, state, facts, now)
    disk = guard("disk", disk_block)
    battery = guard("battery", battery_block, facts)
    thermal = guard("thermal", thermal_block, state, out_dir)
    gpu = guard("gpu", gpu_block)
    network = guard("network", network_block, state, now)
    processes = guard("processes", process_block, state, now)
    try:
        boot = int(re.search(r"sec = (\d+)", sh(["/usr/sbin/sysctl", "-n", "kern.boottime"]).decode()).group(1))
        uptime = {"available": True, "boot_time": boot, "seconds": int(now - boot)}
    except Exception as error:
        uptime = unavailable(error)

    sample = {
        "cpu": cpu.get("percent"),
        "mem": memory.get("used_percent"),
        "gpu": gpu.get("percent"),
        "soc": thermal.get("soc_max_c"),
        "swap": memory.get("swap_used_mb"),
        "rx": network.get("rx_bps"),
        "tx": network.get("tx_bps"),
        "batt": battery.get("percent"),
        "power": battery.get("power_w"),
    }
    history = update_history(state, now, sample)
    blocks = {"cpu": cpu, "memory": memory, "disk": disk, "battery": battery, "thermal": thermal, "gpu": gpu,
              "network": network, "processes": processes, "uptime": uptime}
    data = {
        "version": VERSION,
        "generated_at": datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "interval_s": 15,
        "host": {"model_name": facts.get("model_name"), "model_id": facts.get("model_id"), "chip": facts.get("chip"),
                 "cores": facts.get("ncpu"), "p_cores": facts.get("perf_cores"), "e_cores": facts.get("eff_cores"),
                 "memory_gb": round(facts["memsize"] / 2 ** 30) if facts.get("memsize") else None},
    }
    data.update(blocks)
    data["unavailable"] = {name: block.get("reason") for name, block in blocks.items() if block.get("available") is False}
    data["history"] = history
    children = os.times()
    data["collector"] = {"wall_s": round(time.time() - T0_WALL, 3),
                         "cpu_s": round(time.process_time() - T0_CPU + children.children_user + children.children_system, 3)}
    write_json(state_path, state)
    write_json(out, data)


if __name__ == "__main__":
    main()
