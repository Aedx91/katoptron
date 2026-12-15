// Katoptron Device Wall: adb helpers. Read-only commands only (devices, getprop, wm size,
// dumpsys battery/window, exec-out screencap). Every function takes an injectable runner:
//   run(args: string[], { binary?: boolean, timeout?: number }) -> Promise<string | Buffer>
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function resolveAdbPath(env = process.env) {
  if (env.ADB) return env.ADB;
  if (env.LOCALAPPDATA) {
    const p = path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'adb';
}

// Real runner: execFile, no shell, hard timeout.
export function createRunner({ adbPath = resolveAdbPath(), timeoutMs = 8000 } = {}) {
  return function run(args, { binary = false, timeout = timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      execFile(adbPath, args, {
        encoding: binary ? 'buffer' : 'utf8',
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        if (err) {
          err.stderr = String(stderr || '');
          reject(err);
        } else resolve(stdout);
      });
    });
  };
}

export const DEFAULT_LABELS = {
  RFCW71FYNNB: 'A34',
  RF8NA15H1SE: 'S20',
  'emulator-5554': 'Flip7 FE Main',
  'emulator-5556': 'Flip7 FE Cover',
};

export function loadLabelOverrides(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function labelFor(serial, model, overrides = {}) {
  if (overrides[serial]) return String(overrides[serial]);
  if (DEFAULT_LABELS[serial]) return DEFAULT_LABELS[serial];
  const m = String(model || '').replace(/_/g, ' ').trim();
  return m || serial;
}

// adb devices -l  ->  [{ serial, state, model, product, device, transportId, isEmulator }]
export function parseDevices(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state, ...rest] = parts;
    const kv = {};
    for (const token of rest) {
      const i = token.indexOf(':');
      if (i > 0) kv[token.slice(0, i)] = token.slice(i + 1);
    }
    out.push({
      serial,
      state,
      model: kv.model || '',
      product: kv.product || '',
      device: kv.device || '',
      transportId: kv.transport_id || '',
      isEmulator: serial.startsWith('emulator-'),
    });
  }
  return out;
}

export async function listDevices(run) {
  return parseDevices(await run(['devices', '-l']));
}

export function parseProps(text) {
  const props = {};
  for (const m of String(text).matchAll(/^\[([^\]]+)\]: \[([^\]]*)\]\s*$/gm)) props[m[1]] = m[2];
  return props;
}

export function parseWmSize(text) {
  const t = String(text);
  const pick = (re) => {
    const m = t.match(re);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
  };
  return pick(/Override size:\s*(\d+)x(\d+)/) || pick(/Physical size:\s*(\d+)x(\d+)/);
}

export function parseBattery(text) {
  const t = String(text);
  const num = (k) => {
    const m = t.match(new RegExp(`^\\s*${k}:\\s*(-?\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const level = num('level');
  if (level === null) return null;
  const status = num('status');
  const plugged = /(AC|USB|Wireless) powered: true/.test(t);
  return { level, status, plugged, charging: status === 2 };
}

export function parseFocus(text) {
  const t = String(text);
  let m = t.match(/mCurrentFocus=Window\{[^}]*?\s(?:u\d+\s)?([\w.$]+)\/([\w.$]+)\}/);
  if (!m) m = t.match(/mFocusedApp=.*?\s(?:u\d+\s)?([\w.$]+)\/([\w.$]+)/);
  return m ? { package: m[1], activity: m[2] } : null;
}

async function attempt(fn) {
  try {
    return await fn();
  } catch {
    return null;
  }
}

export async function deviceInfo(run, serial) {
  const s = ['-s', serial];
  const [props, wm, bat, win] = await Promise.all([
    attempt(() => run([...s, 'shell', 'getprop'])),
    attempt(() => run([...s, 'shell', 'wm', 'size'])),
    attempt(() => run([...s, 'shell', 'dumpsys', 'battery'])),
    attempt(() => run([...s, 'shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'])),
  ]);
  const p = props ? parseProps(props) : {};
  return {
    manufacturer: p['ro.product.manufacturer'] || null,
    model: p['ro.product.model'] || null,
    android: p['ro.build.version.release'] || null,
    screen: wm ? parseWmSize(wm) : null,
    battery: bat ? parseBattery(bat) : null,
    foreground: win ? parseFocus(win) : null,
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// exec-out screencap -p. Multi-display devices print a text warning before the PNG; strip it.
export async function frame(run, serial) {
  const buf = await run(['-s', serial, 'exec-out', 'screencap', '-p'], { binary: true, timeout: 10000 });
  if (!Buffer.isBuffer(buf)) throw new Error('screencap returned no binary data');
  const i = buf.indexOf(PNG_SIG);
  if (i < 0) throw new Error(`screencap output is not a PNG (${buf.length} bytes)`);
  return i === 0 ? buf : buf.subarray(i);
}

export function pngSize(buf) {
  if (buf.length < 24 || buf.indexOf(PNG_SIG) !== 0) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export function buildScrcpyArgs(serial, label, { control = false } = {}) {
  const args = ['-s', serial, '--window-title', `Katoptron: ${label}`];
  if (!control) args.push('--no-control');
  return args;
}
