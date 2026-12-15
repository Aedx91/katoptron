# Katoptron Flow Runner
Token-free multi-phone Android UI flow runner (Python 3 stdlib + `adb`).

```powershell
py -3 flow/run_flow.py flow/flows/us-signed-in-smoke.json
py -3 flow/run_flow.py flow/flows/us-signed-in-smoke.json --serials RFCW71FYNNB --out snaps/runs
py -3 -m unittest flow/test_run_flow.py -v
```
Outputs `snaps/runs/<run_id>/run.json`, `<serial>/result.json`, `NN-<step>.png`, and `logcat-e.txt`.
