#!/usr/bin/env python3
"""Token-free multi-phone Android flow runner for Katoptron.

Runs a declarative JSON UI flow concurrently across connected ADB devices
using uiautomator dumps for element lookup (no fixed pixel coordinates).
Python 3 standard library only.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

DEFAULT_TIMEOUT_S = 6.0
DEFAULT_POLL_S = 0.4
MAX_SLEEP_MS = 5000
BOUNDS_RE = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
SIZE_RE = re.compile(r"(?:Override|Physical) size:\s*(\d+)x(\d+)")

AdbRunner = Callable[..., tuple[int, str | bytes, str]]


@dataclass(frozen=True)
class UiNode:
    text: str
    content_desc: str
    bounds: tuple[int, int, int, int]
    clickable: bool = False
    class_name: str = ""
    resource_id: str = ""

    @property
    def center(self) -> tuple[int, int]:
        x1, y1, x2, y2 = self.bounds
        return ((x1 + x2) // 2, (y1 + y2) // 2)

    @property
    def labels(self) -> tuple[str, ...]:
        return tuple(v for v in (self.text, self.content_desc) if v)

    def contains_point(self, x: int, y: int) -> bool:
        x1, y1, x2, y2 = self.bounds
        return x1 <= x <= x2 and y1 <= y <= y2


def default_adb_runner(
    args: list[str],
    *,
    binary: bool = False,
    timeout: float = 30.0,
) -> tuple[int, str | bytes, str]:
    proc = subprocess.run(
        ["adb", *args],
        capture_output=True,
        timeout=timeout,
    )
    stderr = proc.stderr.decode("utf-8", errors="replace")
    if binary:
        return proc.returncode, proc.stdout, stderr
    stdout = proc.stdout.decode("utf-8", errors="replace")
    return proc.returncode, stdout, stderr


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", text.strip().lower()).strip("-")
    return slug or "step"


def parse_ui_xml(xml_text: str) -> list[UiNode]:
    start = xml_text.find("<?xml")
    if start == -1:
        start = xml_text.find("<hierarchy")
    if start == -1:
        return []
    payload = xml_text[start:]
    try:
        root = ET.fromstring(payload)
    except ET.ParseError:
        return []

    nodes: list[UiNode] = []
    for elem in root.iter("node"):
        bounds_str = elem.attrib.get("bounds", "")
        m = BOUNDS_RE.match(bounds_str)
        if not m:
            continue
        bounds = (int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
        nodes.append(
            UiNode(
                text=elem.attrib.get("text", ""),
                content_desc=elem.attrib.get("content-desc", ""),
                bounds=bounds,
                clickable=elem.attrib.get("clickable", "false").lower() == "true",
                class_name=elem.attrib.get("class", ""),
                resource_id=elem.attrib.get("resource-id", ""),
            )
        )
    return nodes


def find_matching_nodes(
    nodes: list[UiNode],
    targets: list[str],
    *,
    class_filter: str | None = None,
) -> list[UiNode]:
    """Match nodes by text or content-desc: exact first, then ci-exact, then ci-contains."""
    pool = nodes
    if class_filter:
        cf = class_filter.lower()
        pool = [n for n in nodes if cf in n.class_name.lower()]

    clean_targets = [t for t in targets if t]
    if not clean_targets:
        return []

    # 1. Exact match (preserving target priority)
    exact: list[UiNode] = []
    for t in clean_targets:
        for n in pool:
            if n.text == t or n.content_desc == t:
                if n not in exact:
                    exact.append(n)
    if exact:
        return exact

    # 2. Case-insensitive exact match
    ci_exact: list[UiNode] = []
    for t in clean_targets:
        tl = t.lower()
        for n in pool:
            if n.text.lower() == tl or n.content_desc.lower() == tl:
                if n not in ci_exact:
                    ci_exact.append(n)
    if ci_exact:
        return ci_exact

    # 3. Case-insensitive contains
    ci_contains: list[UiNode] = []
    for t in clean_targets:
        tl = t.lower()
        for n in pool:
            if tl in n.text.lower() or tl in n.content_desc.lower():
                if n not in ci_contains:
                    ci_contains.append(n)
    return ci_contains


def select_node(
    nodes: list[UiNode],
    targets: list[str],
    *,
    near_text: str | None = None,
    index: int = 0,
    class_filter: str | None = None,
) -> UiNode | None:
    matches = find_matching_nodes(nodes, targets, class_filter=class_filter)
    if not matches:
        return None
    if near_text:
        anchors = find_matching_nodes(nodes, [near_text])
        if not anchors:
            return None
        ax, ay = anchors[0].center
        matches = sorted(
            matches,
            key=lambda n: (abs(n.center[1] - ay), abs(n.center[0] - ax)),
        )
    if index < 0 or index >= len(matches):
        return None
    return matches[index]


def check_denied_text(text: str, deny_list: list[str]) -> str | None:
    if not text:
        return None
    tl = text.lower()
    for denied in deny_list:
        if denied and denied.lower() in tl:
            return denied
    return None


def check_denied_node(node: UiNode, deny_list: list[str]) -> str | None:
    for label in node.labels:
        hit = check_denied_text(label, deny_list)
        if hit:
            return hit
    return None


def check_denied_point(
    nodes: list[UiNode],
    x: int,
    y: int,
    deny_list: list[str],
) -> str | None:
    for node in nodes:
        if node.contains_point(x, y):
            hit = check_denied_node(node, deny_list)
            if hit:
                return hit
    return None


def escape_adb_text(text: str) -> str:
    """Escape text for `adb shell input text`."""
    special = set(r'&|;<>()$`\"\'*?!~#[]{}')
    out: list[str] = []
    for ch in text:
        if ch == " ":
            out.append("%s")
        elif ch in special:
            out.append("\\" + ch)
        else:
            out.append(ch)
    return "".join(out)


def normalize_keycode(code: str) -> str:
    c = str(code).strip().upper()
    if c.isdigit() or c.startswith("KEYCODE_"):
        return c
    return f"KEYCODE_{c}"


def list_devices(runner: AdbRunner) -> list[dict[str, str]]:
    rc, out, _ = runner(["devices", "-l"])
    if rc != 0 or not isinstance(out, str):
        return []
    devices: list[dict[str, str]] = []
    for line in out.splitlines()[1:]:
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 2 or parts[1] != "device":
            continue
        serial = parts[0]
        model = ""
        for tok in parts[2:]:
            if tok.startswith("model:"):
                model = tok.split(":", 1)[1]
                break
        if not model:
            prc, pout, _ = runner(["-s", serial, "shell", "getprop", "ro.product.model"])
            if prc == 0 and isinstance(pout, str):
                model = pout.strip()
        devices.append({"serial": serial, "model": model or "unknown"})
    return devices


def get_screen_size(runner: AdbRunner, serial: str) -> tuple[int, int]:
    rc, out, _ = runner(["-s", serial, "shell", "wm", "size"])
    if rc == 0 and isinstance(out, str):
        override = re.search(r"Override size:\s*(\d+)x(\d+)", out)
        if override:
            return int(override.group(1)), int(override.group(2))
        phys = re.search(r"Physical size:\s*(\d+)x(\d+)", out)
        if phys:
            return int(phys.group(1)), int(phys.group(2))
    return (1080, 2340)


def dump_ui(runner: AdbRunner, serial: str) -> list[UiNode]:
    rc, _, _ = runner(
        ["-s", serial, "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"],
        timeout=15.0,
    )
    if rc != 0:
        return []
    rc2, xml_out, _ = runner(
        ["-s", serial, "exec-out", "cat", "/sdcard/window_dump.xml"],
        timeout=10.0,
    )
    if rc2 != 0 or not isinstance(xml_out, str):
        return []
    return parse_ui_xml(xml_out)


def take_screenshot(runner: AdbRunner, serial: str, dest: Path) -> bool:
    rc, data, _ = runner(["-s", serial, "exec-out", "screencap", "-p"], binary=True, timeout=15.0)
    if rc != 0 or not isinstance(data, (bytes, bytearray)) or not data:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    return True


def get_app_pid(runner: AdbRunner, serial: str, package: str) -> str | None:
    if not package:
        return None
    rc, out, _ = runner(["-s", serial, "shell", "pidof", package], timeout=10.0)
    if rc != 0 or not isinstance(out, str):
        return None
    tokens = out.strip().split()
    return tokens[0] if tokens else None


def collect_logcat_errors(
    runner: AdbRunner,
    serial: str,
    package: str,
    pid: str | None,
    dest: Path,
) -> int:
    rc, out, _ = runner(["-s", serial, "logcat", "-d", "*:E"], timeout=15.0)
    raw = out if (rc == 0 and isinstance(out, str)) else ""
    filtered: list[str] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        if pid:
            parts = line.split()
            # threadtime: MM-DD HH:MM:SS.mmm PID TID E Tag: msg
            if len(parts) >= 4 and parts[2] == pid:
                filtered.append(line)
            elif f"({pid})" in line or f" {pid} " in line:
                filtered.append(line)
        elif package and package in line:
            filtered.append(line)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(filtered) + ("\n" if filtered else ""), encoding="utf-8")
    return len(filtered)


def step_targets(step: dict[str, Any]) -> list[str]:
    if "any_of" in step and isinstance(step["any_of"], list):
        return [str(x) for x in step["any_of"] if str(x)]
    if "text" in step and step["text"] is not None:
        return [str(step["text"])]
    return []


def write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def execute_step(
    *,
    step: dict[str, Any],
    step_index: int,
    serial: str,
    width: int,
    height: int,
    device_dir: Path,
    deny_list: list[str],
    runner: AdbRunner,
    clock: Callable[[], float],
    sleeper: Callable[[float], None],
    is_cleanup: bool = False,
) -> dict[str, Any]:
    action = str(step.get("action", "")).strip()
    name = str(step.get("name") or f"{action}-{step_index}")
    t0 = clock()
    shot_name: str | None = None
    error: str | None = None
    status = "pass"

    timeout_s = float(step.get("timeout_s", DEFAULT_TIMEOUT_S))
    poll_s = float(step.get("poll_s", DEFAULT_POLL_S))

    try:
        if action == "launch":
            pkg = str(step["package"])
            if step.get("cold", True):
                runner(["-s", serial, "shell", "am", "force-stop", pkg])
            rc, _, err = runner(
                [
                    "-s",
                    serial,
                    "shell",
                    "monkey",
                    "-p",
                    pkg,
                    "-c",
                    "android.intent.category.LAUNCHER",
                    "1",
                ]
            )
            if rc != 0:
                raise RuntimeError(f"launch failed for {pkg}: {err.strip()}")

        elif action in ("tap", "tap_if_present"):
            targets = step_targets(step)
            for t in targets:
                denied = check_denied_text(t, deny_list)
                if denied:
                    raise RuntimeError(f"denied target '{t}' matches deny entry '{denied}'")

            if action == "tap_if_present" and "timeout_s" not in step:
                timeout_s = 2.0

            near_text = step.get("near_text")
            idx = int(step.get("index", 0))
            class_filter = step.get("class_filter")
            deadline = clock() + timeout_s
            matched: UiNode | None = None
            last_nodes: list[UiNode] = []

            while True:
                last_nodes = dump_ui(runner, serial)
                if targets:
                    matched = select_node(
                        last_nodes,
                        targets,
                        near_text=near_text,
                        index=idx,
                        class_filter=class_filter,
                    )
                if matched is not None:
                    break
                if clock() >= deadline:
                    break
                sleeper(poll_s)

            if matched is not None:
                denied = check_denied_node(matched, deny_list)
                if denied:
                    raise RuntimeError(
                        f"denied node {matched.labels!r} matches deny entry '{denied}'"
                    )
                cx, cy = matched.center
                rc, _, err = runner(["-s", serial, "shell", "input", "tap", str(cx), str(cy)])
                if rc != 0:
                    raise RuntimeError(f"input tap failed: {err.strip()}")
            elif "fallback_frac" in step and step["fallback_frac"] is not None:
                fx, fy = step["fallback_frac"]
                cx = int(round(float(fx) * width))
                cy = int(round(float(fy) * height))
                denied = check_denied_point(last_nodes, cx, cy, deny_list)
                if denied:
                    raise RuntimeError(
                        f"denied point ({cx},{cy}) hits node matching deny entry '{denied}'"
                    )
                rc, _, err = runner(["-s", serial, "shell", "input", "tap", str(cx), str(cy)])
                if rc != 0:
                    raise RuntimeError(f"fallback input tap failed: {err.strip()}")
            elif action == "tap_if_present":
                status = "skip"
            else:
                raise RuntimeError(
                    f"target not found after {timeout_s:.1f}s: {targets!r}"
                )

        elif action == "type":
            text = str(step.get("text", ""))
            escaped = escape_adb_text(text)
            rc, _, err = runner(["-s", serial, "shell", "input", "text", escaped])
            if rc != 0:
                raise RuntimeError(f"input text failed: {err.strip()}")

        elif action == "key":
            raw_code = step.get("keycode", step.get("key", ""))
            keycode = normalize_keycode(str(raw_code))
            until_absent = step.get("until_absent")
            until_present = step.get("until_present")
            max_presses = int(step.get("max_presses", 4 if (until_absent or until_present) else 1))
            repeat = int(step.get("repeat", 1))
            presses = max_presses if (until_absent or until_present) else repeat

            for i in range(presses):
                rc, _, err = runner(["-s", serial, "shell", "input", "keyevent", keycode])
                if rc != 0:
                    raise RuntimeError(f"keyevent {keycode} failed: {err.strip()}")
                if until_absent or until_present:
                    sleeper(poll_s)
                    nodes = dump_ui(runner, serial)
                    if until_absent and not find_matching_nodes(nodes, [str(until_absent)]):
                        break
                    if until_present and find_matching_nodes(nodes, [str(until_present)]):
                        break
                    if i == presses - 1:
                        cond = f"absent '{until_absent}'" if until_absent else f"present '{until_present}'"
                        raise RuntimeError(f"key {keycode} did not reach {cond} after {presses} presses")

        elif action == "swipe":
            coords = step.get("coords") or step.get("frac")
            if not coords or len(coords) != 4:
                raise RuntimeError("swipe requires 4 fractional coords [x1,y1,x2,y2]")
            x1 = int(round(float(coords[0]) * width))
            y1 = int(round(float(coords[1]) * height))
            x2 = int(round(float(coords[2]) * width))
            y2 = int(round(float(coords[3]) * height))
            dur = int(step.get("duration_ms", 300))
            rc, _, err = runner(
                ["-s", serial, "shell", "input", "swipe", str(x1), str(y1), str(x2), str(y2), str(dur)]
            )
            if rc != 0:
                raise RuntimeError(f"input swipe failed: {err.strip()}")

        elif action in ("wait_for", "assert_text"):
            targets = step_targets(step)
            min_matches = int(step.get("min_matches", 1))
            class_filter = step.get("class_filter")
            deadline = clock() + timeout_s
            found_count = 0
            while True:
                nodes = dump_ui(runner, serial)
                if targets:
                    matches = find_matching_nodes(nodes, targets, class_filter=class_filter)
                elif class_filter:
                    cf = class_filter.lower()
                    matches = [n for n in nodes if cf in n.class_name.lower() and (n.text or n.content_desc)]
                else:
                    matches = []
                found_count = len(matches)
                if found_count >= min_matches:
                    break
                if clock() >= deadline:
                    if action == "wait_for" and "fallback_sleep_ms" in step:
                        ms = min(MAX_SLEEP_MS, max(0, int(step["fallback_sleep_ms"])))
                        if ms > 0:
                            sleeper(ms / 1000.0)
                        status = "skip"
                        break
                    raise RuntimeError(
                        f"{action} failed after {timeout_s:.1f}s: targets={targets!r} "
                        f"min_matches={min_matches} found={found_count}"
                    )
                sleeper(poll_s)

        elif action == "assert_absent":
            targets = step_targets(step)
            deadline = clock() + timeout_s
            while True:
                nodes = dump_ui(runner, serial)
                matches = find_matching_nodes(nodes, targets)
                if not matches:
                    break
                if clock() >= deadline:
                    raise RuntimeError(
                        f"assert_absent failed after {timeout_s:.1f}s: still saw {targets!r}"
                    )
                sleeper(poll_s)

        elif action == "shot":
            fname = f"{step_index:02d}-{slugify(name)}.png"
            ok = take_screenshot(runner, serial, device_dir / fname)
            if not ok:
                raise RuntimeError(f"screencap failed for {fname}")
            shot_name = fname

        elif action == "sleep":
            ms = int(step.get("ms", 0))
            if ms < 0 or ms > MAX_SLEEP_MS:
                raise RuntimeError(f"sleep ms={ms} out of allowed range 0..{MAX_SLEEP_MS}")
            sleeper(ms / 1000.0)

        else:
            raise RuntimeError(f"unknown action: {action!r}")

    except Exception as exc:
        status = "fail"
        error = str(exc)
        if not is_cleanup:
            fail_fname = f"{step_index:02d}-{slugify(name)}.png"
            if take_screenshot(runner, serial, device_dir / fail_fname):
                shot_name = fail_fname

    elapsed_ms = int(round((clock() - t0) * 1000))
    return {
        "i": step_index,
        "name": name,
        "action": action,
        "status": status,
        "ms": elapsed_ms,
        "shot": shot_name,
        "error": error,
    }


def run_device_flow(
    *,
    device: dict[str, str],
    flow: dict[str, Any],
    flow_name: str,
    run_dir: Path,
    runner: AdbRunner,
    clock: Callable[[], float],
    sleeper: Callable[[float], None],
) -> dict[str, Any]:
    serial = device["serial"]
    model = device.get("model", "unknown")
    device_dir = run_dir / serial
    device_dir.mkdir(parents=True, exist_ok=True)

    width, height = get_screen_size(runner, serial)
    started = utc_now_iso()
    deny_list = [str(x) for x in flow.get("deny", [])]
    steps = list(flow.get("steps", []))
    cleanup_steps = list(flow.get("cleanup", []))
    package = str(flow.get("package", ""))
    if not package:
        for s in steps:
            if s.get("action") == "launch" and s.get("package"):
                package = str(s["package"])
                break

    step_results: list[dict[str, Any]] = []
    failed = False
    captured_pid: str | None = None

    for idx, step in enumerate(steps, start=1):
        res = execute_step(
            step=step,
            step_index=idx,
            serial=serial,
            width=width,
            height=height,
            device_dir=device_dir,
            deny_list=deny_list,
            runner=runner,
            clock=clock,
            sleeper=sleeper,
        )
        step_results.append(res)
        if package and not captured_pid:
            captured_pid = get_app_pid(runner, serial, package)
        if res["status"] == "fail":
            failed = True
            break

    if package:
        latest_pid = get_app_pid(runner, serial, package)
        if latest_pid:
            captured_pid = latest_pid

    if failed and cleanup_steps:
        for cidx, cstep in enumerate(cleanup_steps, start=1):
            execute_step(
                step=cstep,
                step_index=cidx,
                serial=serial,
                width=width,
                height=height,
                device_dir=device_dir,
                deny_list=deny_list,
                runner=runner,
                clock=clock,
                sleeper=sleeper,
                is_cleanup=True,
            )

    logcat_errors = collect_logcat_errors(
        runner,
        serial,
        package,
        captured_pid,
        device_dir / "logcat-e.txt",
    )

    ended = utc_now_iso()
    result = {
        "serial": serial,
        "model": model,
        "size": f"{width}x{height}",
        "flow": flow_name,
        "status": "fail" if failed else "pass",
        "started": started,
        "ended": ended,
        "steps": step_results,
        "logcat_errors": logcat_errors,
    }
    write_json_atomic(device_dir / "result.json", result)
    return result


def run_flow(
    flow_path: str | Path,
    *,
    serials: str = "all",
    out_dir: str | Path = "snaps/runs",
    runner: AdbRunner = default_adb_runner,
    clock: Callable[[], float] = time.monotonic,
    sleeper: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    flow_file = Path(flow_path)
    flow = json.loads(flow_file.read_text(encoding="utf-8"))
    flow_name = str(flow.get("name") or flow_file.stem)
    steps_total = len(flow.get("steps", []))

    connected = list_devices(runner)
    if serials.strip().lower() == "all":
        target_devices = connected
    else:
        wanted = [s.strip() for s in serials.split(",") if s.strip()]
        by_serial = {d["serial"]: d for d in connected}
        target_devices = [
            by_serial.get(s, {"serial": s, "model": "unknown"}) for s in wanted
        ]

    if not target_devices:
        raise RuntimeError("No connected ADB devices in 'device' state")

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    run_id = f"{ts}-{slugify(flow_name)}"
    run_dir = Path(out_dir) / run_id
    run_dir.mkdir(parents=True, exist_ok=True)

    started = utc_now_iso()
    lock = threading.Lock()
    device_summaries: dict[str, dict[str, Any]] = {
        d["serial"]: {
            "serial": d["serial"],
            "model": d.get("model", "unknown"),
            "status": "running",
            "steps_total": steps_total,
            "steps_passed": 0,
        }
        for d in target_devices
    }

    run_doc: dict[str, Any] = {
        "run_id": run_id,
        "flow": flow_name,
        "started": started,
        "ended": None,
        "status": "running",
        "devices": [device_summaries[d["serial"]] for d in target_devices],
    }
    write_json_atomic(run_dir / "run.json", run_doc)

    def _worker(dev: dict[str, str]) -> dict[str, Any]:
        res = run_device_flow(
            device=dev,
            flow=flow,
            flow_name=flow_name,
            run_dir=run_dir,
            runner=runner,
            clock=clock,
            sleeper=sleeper,
        )
        passed_count = sum(1 for s in res["steps"] if s["status"] in ("pass", "skip"))
        with lock:
            device_summaries[dev["serial"]] = {
                "serial": dev["serial"],
                "model": res["model"],
                "status": res["status"],
                "steps_total": steps_total,
                "steps_passed": passed_count,
            }
            run_doc["devices"] = [device_summaries[d["serial"]] for d in target_devices]
            write_json_atomic(run_dir / "run.json", run_doc)
        return res

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(target_devices)) as pool:
        futures = [pool.submit(_worker, d) for d in target_devices]
        device_results = [f.result() for f in futures]

    all_passed = all(r["status"] == "pass" for r in device_results)
    run_doc["ended"] = utc_now_iso()
    run_doc["status"] = "pass" if all_passed else "fail"
    write_json_atomic(run_dir / "run.json", run_doc)
    return run_doc


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Katoptron multi-phone UI flow runner")
    parser.add_argument("flow", help="Path to flow JSON file")
    parser.add_argument(
        "--serials",
        default="all",
        help="Comma-separated ADB serials or 'all' (default: all)",
    )
    parser.add_argument(
        "--out",
        default="snaps/runs",
        help="Output root directory (default: snaps/runs)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        run_doc = run_flow(args.flow, serials=args.serials, out_dir=args.out)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(run_doc, indent=2))
    return 0 if run_doc["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
