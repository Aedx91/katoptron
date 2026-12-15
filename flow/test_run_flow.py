#!/usr/bin/env python3
"""Unit tests for Katoptron flow runner using a fake ADB stub (no real phone)."""

from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

from flow import run_flow as rf


FAKE_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRfake"


class FakeClock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += max(0.0, float(seconds))


class FakeAdb:
    """In-memory ADB stub supporting multiple serials and scripted UI dumps."""

    def __init__(
        self,
        devices: dict[str, dict[str, Any]],
    ) -> None:
        self.devices = devices
        self.calls: list[list[str]] = []

    def __call__(
        self,
        args: list[str],
        *,
        binary: bool = False,
        timeout: float = 30.0,
    ) -> tuple[int, str | bytes, str]:
        self.calls.append(list(args))
        if args[:2] == ["devices", "-l"]:
            lines = ["List of devices attached"]
            for serial, info in self.devices.items():
                model = info.get("model", "TestPhone")
                lines.append(f"{serial} device product:p model:{model} device:d")
            return 0, "\n".join(lines) + "\n", ""

        if len(args) >= 2 and args[0] == "-s":
            serial = args[1]
            info = self.devices.get(serial)
            if info is None:
                return 1, b"" if binary else "", f"device '{serial}' not found"
            rest = args[2:]

            if rest == ["shell", "wm", "size"]:
                size = info.get("size", "1080x2340")
                return 0, f"Physical size: {size}\n", ""

            if rest[:2] == ["shell", "getprop"]:
                return 0, info.get("model", "TestPhone") + "\n", ""

            if rest[:3] == ["shell", "uiautomator", "dump"]:
                return 0, "UI hierchary dumped to: /sdcard/window_dump.xml\n", ""

            if rest[:2] == ["exec-out", "cat"]:
                xml_provider = info.get("xml")
                if callable(xml_provider):
                    xml = xml_provider(self.calls)
                else:
                    xml = str(xml_provider or "<hierarchy></hierarchy>")
                return 0, xml, ""

            if rest[:2] == ["exec-out", "screencap"]:
                return 0, FAKE_PNG, ""

            if rest[:2] == ["shell", "pidof"]:
                return 0, str(info.get("pid", "4242")) + "\n", ""

            if rest[:3] == ["logcat", "-d", "*:E"]:
                return 0, str(info.get("logcat", "")), ""

            if rest[:2] == ["shell", "am"] or rest[:2] == ["shell", "monkey"]:
                return 0, "ok\n", ""

            if rest[:2] == ["shell", "input"]:
                return 0, "", ""

        return 0, b"" if binary else "", ""


class TestMatcher(unittest.TestCase):
    SAMPLE_XML = """<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
    <hierarchy rotation="0">
      <node text="Add dish" content-desc="" bounds="[0,0][200,100]" clickable="true" />
      <node text="Add" content-desc="" bounds="[200,0][400,100]" clickable="true" />
      <node text="" content-desc="Solo esta vez" bounds="[100,500][500,600]" clickable="true" />
      <node text="QA flow" content-desc="" bounds="[40,300][700,380]" clickable="true" />
      <node text="" content-desc="Remove note" bounds="[800,100][920,180]" clickable="true" />
      <node text="" content-desc="Remove note" bounds="[800,300][920,380]" clickable="true" />
    </hierarchy>
    """

    def setUp(self) -> None:
        self.nodes = rf.parse_ui_xml(self.SAMPLE_XML)

    def test_exact_match_beats_contains(self) -> None:
        matched = rf.select_node(self.nodes, ["Add"])
        self.assertIsNotNone(matched)
        assert matched is not None
        self.assertEqual(matched.text, "Add")
        self.assertEqual(matched.center, (300, 50))

    def test_case_insensitive_contains_fallback(self) -> None:
        matched = rf.select_node(self.nodes, ["dish"])
        self.assertIsNotNone(matched)
        assert matched is not None
        self.assertEqual(matched.text, "Add dish")
        self.assertEqual(matched.center, (100, 50))

    def test_any_of_locale_variant(self) -> None:
        matched = rf.select_node(self.nodes, ["Only this time", "Solo esta vez"])
        self.assertIsNotNone(matched)
        assert matched is not None
        self.assertEqual(matched.content_desc, "Solo esta vez")
        self.assertEqual(matched.center, (300, 550))

    def test_near_text_picks_closest_row_button(self) -> None:
        matched = rf.select_node(self.nodes, ["Remove note"], near_text="QA flow")
        self.assertIsNotNone(matched)
        assert matched is not None
        self.assertEqual(matched.center, (860, 340))


class TestFlowRunner(unittest.TestCase):
    def test_deny_list_blocks_target_and_never_taps(self) -> None:
        xml = """<hierarchy>
          <node text="Save Date" content-desc="" bounds="[100,100][300,200]" clickable="true" />
          <node text="Continue with Google" content-desc="" bounds="[100,300][500,400]" clickable="true" />
        </hierarchy>"""
        adb = FakeAdb({"SER1": {"model": "SM_A346M", "size": "1080x2340", "xml": xml}})
        clock = FakeClock()

        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "deny.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "deny-test",
                        "package": "com.aedxstudios.us",
                        "deny": ["Save Date", "Continue with Google", "Poke"],
                        "steps": [
                            {"name": "bad-tap", "action": "tap", "text": "Save Date"},
                        ],
                        "cleanup": [
                            {"name": "go-home", "action": "key", "keycode": "HOME"},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            run_doc = rf.run_flow(
                flow_path,
                out_dir=Path(tmp) / "runs",
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )

            self.assertEqual(run_doc["status"], "fail")
            tap_calls = [c for c in adb.calls if "tap" in c]
            self.assertEqual(tap_calls, [])
            key_calls = [c for c in adb.calls if "KEYCODE_HOME" in c]
            self.assertEqual(len(key_calls), 1)

            res_path = Path(tmp) / "runs" / run_doc["run_id"] / "SER1" / "result.json"
            res = json.loads(res_path.read_text(encoding="utf-8"))
            self.assertEqual(res["steps"][0]["status"], "fail")
            self.assertIn("denied", res["steps"][0]["error"].lower())

    def test_deny_list_blocks_fallback_frac_on_denied_node(self) -> None:
        xml = """<hierarchy>
          <node text="Continue with Google" content-desc="" bounds="[0,0][1080,2340]" clickable="true" />
        </hierarchy>"""
        adb = FakeAdb({"SER1": {"model": "SM_A346M", "size": "1080x2340", "xml": xml}})
        clock = FakeClock()

        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "deny-fallback.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "deny-fallback",
                        "package": "com.aedxstudios.us",
                        "deny": ["Continue with Google"],
                        "steps": [
                            {
                                "name": "tap-missing-with-fallback",
                                "action": "tap",
                                "text": "Missing",
                                "timeout_s": 1,
                                "fallback_frac": [0.5, 0.5],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            run_doc = rf.run_flow(
                flow_path,
                out_dir=Path(tmp) / "runs",
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )
            self.assertEqual(run_doc["status"], "fail")
            self.assertEqual([c for c in adb.calls if "tap" in c], [])

    def test_timeout_fails_captures_screenshot_and_runs_cleanup(self) -> None:
        xml = "<hierarchy><node text='Other' content-desc='' bounds='[0,0][100,100]' /></hierarchy>"
        adb = FakeAdb({"SER1": {"model": "SM_A346M", "size": "1080x2340", "xml": xml}})
        clock = FakeClock()

        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "timeout.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "timeout-test",
                        "package": "com.aedxstudios.us",
                        "steps": [
                            {
                                "name": "missing-btn",
                                "action": "tap",
                                "text": "NonExistent",
                                "timeout_s": 2,
                            },
                            {
                                "name": "never-reached",
                                "action": "key",
                                "keycode": "ENTER",
                            },
                        ],
                        "cleanup": [
                            {"name": "cleanup-home", "action": "key", "keycode": "HOME"},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            run_doc = rf.run_flow(
                flow_path,
                out_dir=Path(tmp) / "runs",
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )

            self.assertEqual(run_doc["status"], "fail")
            dev_dir = Path(tmp) / "runs" / run_doc["run_id"] / "SER1"
            res = json.loads((dev_dir / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(res["status"], "fail")
            self.assertEqual(len(res["steps"]), 1)
            self.assertEqual(res["steps"][0]["status"], "fail")
            self.assertEqual(res["steps"][0]["shot"], "01-missing-btn.png")
            self.assertTrue((dev_dir / "01-missing-btn.png").exists())
            self.assertIn("not found", res["steps"][0]["error"])

            # Cleanup ran HOME, second main step never ran ENTER
            self.assertTrue(any("KEYCODE_HOME" in c for c in adb.calls))
            self.assertFalse(any("KEYCODE_ENTER" in c for c in adb.calls))

    def test_multi_phone_pass_and_exact_schema(self) -> None:
        xml = """<hierarchy>
          <node text="Our To-Do" content-desc="" bounds="[0,2100][300,2300]" clickable="true" />
          <node text="QA flow" content-desc="" bounds="[50,400][600,500]" clickable="true" />
        </hierarchy>"""
        logcat_a34 = (
            "12-15 06:45:01.100  5001  5001 E Flutter : app error one\n"
            "12-15 06:45:02.200  9999  9999 E OtherApp : unrelated error\n"
            "12-15 06:45:03.300  5001  5002 E Flutter : app error two\n"
        )
        adb = FakeAdb(
            {
                "RFCW71FYNNB": {
                    "model": "SM_A346M",
                    "size": "1080x2340",
                    "xml": xml,
                    "pid": "5001",
                    "logcat": logcat_a34,
                },
                "RF8NA15H1SE": {
                    "model": "SM_N985F",
                    "size": "720x1544",
                    "xml": xml,
                    "pid": "6002",
                    "logcat": "",
                },
            }
        )
        clock = FakeClock()

        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "smoke.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "multi-smoke",
                        "package": "com.aedxstudios.us",
                        "steps": [
                            {"name": "launch", "action": "launch", "package": "com.aedxstudios.us"},
                            {"name": "tap-todo", "action": "tap", "text": "Our To-Do"},
                            {
                                "name": "opt-perm",
                                "action": "tap_if_present",
                                "any_of": ["Only this time", "Solo esta vez"],
                                "timeout_s": 1,
                            },
                            {"name": "check-row", "action": "assert_text", "text": "QA flow"},
                            {"name": "snap", "action": "shot"},
                        ],
                    }
                ),
                encoding="utf-8",
            )
            out_root = Path(tmp) / "runs"
            run_doc = rf.run_flow(
                flow_path,
                out_dir=out_root,
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )

            # run.json schema
            self.assertRegex(run_doc["run_id"], r"^\d{8}-\d{6}-multi-smoke$")
            self.assertEqual(
                set(run_doc.keys()),
                {"run_id", "flow", "started", "ended", "status", "devices"},
            )
            self.assertEqual(run_doc["status"], "pass")
            self.assertEqual(len(run_doc["devices"]), 2)
            for dev_summary in run_doc["devices"]:
                self.assertEqual(
                    set(dev_summary.keys()),
                    {"serial", "model", "status", "steps_total", "steps_passed"},
                )
                self.assertEqual(dev_summary["status"], "pass")
                self.assertEqual(dev_summary["steps_total"], 5)
                self.assertEqual(dev_summary["steps_passed"], 5)

            # result.json schema + logcat filtering + PNG screenshot
            run_dir = out_root / run_doc["run_id"]
            self.assertTrue((run_dir / "run.json").exists())

            a34_dir = run_dir / "RFCW71FYNNB"
            a34_res = json.loads((a34_dir / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(
                set(a34_res.keys()),
                {"serial", "model", "size", "flow", "status", "started", "ended", "steps", "logcat_errors"},
            )
            self.assertEqual(a34_res["size"], "1080x2340")
            self.assertEqual(a34_res["logcat_errors"], 2)
            self.assertTrue((a34_dir / "logcat-e.txt").exists())
            self.assertEqual(
                len((a34_dir / "logcat-e.txt").read_text(encoding="utf-8").splitlines()),
                2,
            )
            self.assertEqual(a34_res["steps"][2]["status"], "skip")
            self.assertEqual(a34_res["steps"][4]["shot"], "05-snap.png")
            self.assertTrue((a34_dir / "05-snap.png").exists())
            for step_doc in a34_res["steps"]:
                self.assertEqual(
                    set(step_doc.keys()),
                    {"i", "name", "action", "status", "ms", "shot", "error"},
                )

            s20_res = json.loads((run_dir / "RF8NA15H1SE" / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(s20_res["size"], "720x1544")
            self.assertEqual(s20_res["logcat_errors"], 0)

    def test_sleep_over_5000ms_fails(self) -> None:
        adb = FakeAdb({"SER1": {"model": "SM_A346M", "size": "1080x2340", "xml": "<hierarchy/>"}})
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "bad-sleep.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "bad-sleep",
                        "steps": [{"name": "too-long", "action": "sleep", "ms": 6000}],
                    }
                ),
                encoding="utf-8",
            )
            run_doc = rf.run_flow(
                flow_path,
                out_dir=Path(tmp) / "runs",
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )
            self.assertEqual(run_doc["status"], "fail")

    def test_wait_for_fallback_sleep_marks_skip(self) -> None:
        adb = FakeAdb({"SER1": {"model": "SM_A346M", "size": "1080x2340", "xml": "<hierarchy/>"}})
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as tmp:
            flow_path = Path(tmp) / "fallback-wait.json"
            flow_path.write_text(
                json.dumps(
                    {
                        "name": "fallback-wait",
                        "steps": [
                            {
                                "name": "wait-missing-body",
                                "action": "wait_for",
                                "text": "QA flow",
                                "timeout_s": 1,
                                "fallback_sleep_ms": 500,
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            run_doc = rf.run_flow(
                flow_path,
                out_dir=Path(tmp) / "runs",
                runner=adb,
                clock=clock,
                sleeper=clock.sleep,
            )
            self.assertEqual(run_doc["status"], "pass")
            res = json.loads(
                (Path(tmp) / "runs" / run_doc["run_id"] / "SER1" / "result.json").read_text(encoding="utf-8")
            )
            self.assertEqual(res["steps"][0]["status"], "skip")


class TestUsSignedInSmokeFlow(unittest.TestCase):
    def test_focus_add_idea_has_no_blind_calendar_fallback(self) -> None:
        flow_path = Path(__file__).parent / "flows" / "us-signed-in-smoke.json"
        flow = json.loads(flow_path.read_text(encoding="utf-8"))
        steps = flow["steps"]
        by_name = {step["name"]: step for step in steps}

        focus = by_name["focus-add-idea"]
        self.assertEqual(focus["any_of"][0], "New to-do")
        self.assertNotIn("fallback_frac", focus)
        self.assertEqual(focus["timeout_s"], 6)

        names = [step["name"] for step in steps]
        self.assertLess(names.index("open-todo"), names.index("focus-add-idea"))
        self.assertLess(names.index("todo-deleted"), names.index("open-calendar"))


if __name__ == "__main__":
    unittest.main()
