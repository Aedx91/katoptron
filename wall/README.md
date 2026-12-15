# Katoptron Device Wall

One page that shows every adb device live (screencap polling), with a layout switch and an
activity panel. Loopback only (127.0.0.1:4791). Node built-ins only, no install step.

## Run

    node wall/server.mjs          (from the repo root)
    wall\start-wall.cmd           (starts it minimized and opens Chrome)

Open http://127.0.0.1:4791. Set `WALL_PORT` to change the port, `ADB` to point at a specific adb.exe
(default: the Android SDK platform-tools under `%LOCALAPPDATA%`, else `adb` on PATH).

## What it does

- Layouts: Grid (auto-fit), 2x2, Row, Focus (one big, rest in a strip). Layout and panel state are
  remembered in localStorage.
- Each tile keeps the device's real aspect ratio, shows label, serial, model, Android, screen size,
  battery, foreground app, connection state and a live fps figure. Polling pauses when the tab is hidden.
  A device that disappears stays as a greyed tile with its last frame.
- Buttons per tile: Open scrcpy (native window titled `Katoptron: <label>`, `--no-control` unless the
  toolbar "scrcpy control" box is ticked), Screenshot (saved to `snaps/wall/<label>-<timestamp>.png`).
- Activity panel reads `GET /api/activity`, served by `wall/activity.mjs` when that file exists
  (workers, per-device orders, recent log errors). Without it the API returns an empty shape.

## Labels

Defaults: RFCW71FYNNB=A34, RF8NA15H1SE=S20, emulator-5554=Flip7 FE Main, emulator-5556=Flip7 FE Cover;
any other serial uses its model name. Override with `wall/devices.json`: `{ "SERIAL": "Label" }`.

## API

- `GET /api/devices` - devices with info (cached a few seconds)
- `GET /api/devices/:serial/frame.png` - latest screencap (one in flight per device, min 700 ms apart; headers `x-frame-id`, `x-frame-width/height`, `x-frame-stale`)
- `GET /api/activity`
- `POST /api/devices/:serial/scrcpy` body `{ "control": false }`
- `POST /api/devices/:serial/screenshot`

The server only issues read-only adb commands (devices, getprop, wm size, dumpsys, screencap). The scrcpy
action starts scrcpy; everything else never touches the device.

## Test

    node --test wall/server.test.mjs      (Node 24 does not accept the bare directory form)
