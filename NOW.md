# Katoptron: now

## Goal

Katoptron is DAGO40s canonical real-phone testing and mirroring harness for BOTH the Studio App Testing and Development Farm (studio Flutter/Kotlin apps and mobile web) AND Prado Farm (Lane B real-phone snapshots/mirroring). Confirmed by Aedx 2026-12-04 (option 3).

## Verified state (2026-12-04)

- .venv Python 3.15.2 with editable phone-harness 0.3.3 detects live USB phones on DAGO40: SM-N985F Android 13 RF8NA15H1SE and SM-A346M Android 16 RFCW71FYNNB (adb devices -l + phone-harness android, read-only).
- Prior Muse snap.py and gallery.mjs present in untracked katoptron/ folder: katoptron/snap.py (connection_state ready check, KATOPTRON_URL/APP + KATOPTRON_OUT, screenshot/screen/ui/logcat -> meta.json) and katoptron/gallery.mjs (node katoptron/gallery.mjs [snapsDir] -> index.html with inlined PNGs). Not yet committed.

## Next action

Run a fresh snap + gallery check on an authorized app/web target when Aedx asks, and decide whether to commit untracked katoptron/ snap.py + gallery.mjs + kernel files.

## Blockers

- Redmi 13 (eii749izljw4pfpv) and SM-A047M (R58W30LQ6PK) unplugged (only 2/4 phones on adb 2026-12-04).
- Upstream Windows unittest discover fails (native crash + test_workspace.PackagedWorkspace failure) and is skipped in CI (fake adb is shell script).
