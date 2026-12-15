// Katoptron Device Wall server. Loopback only. Node built-ins only.
//   node wall/server.mjs        -> http://127.0.0.1:4791
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createRunner, listDevices, deviceInfo, frame as adbFrame, pngSize,
  labelFor, loadLabelOverrides, buildScrcpyArgs,
} from './adb.mjs';
import {
  listRuns, readRun, resolveRunPng, isSafeFlowName,
} from './runs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};

export const emptyActivity = (now = Date.now()) => ({
  generatedAt: new Date(now).toISOString(), workers: [], devices: {},
});

export function createWall({
  run = createRunner(),
  spawn = nodeSpawn,
  now = () => Date.now(),
  rootDir = path.resolve(HERE, '..'),
  runsDir = process.env.KATOPTRON_RUNS ? path.resolve(process.env.KATOPTRON_RUNS) : null,
  labelsFile = path.join(HERE, 'devices.json'),
  activityModule = path.join(HERE, 'activity.mjs'),
  minFrameMs = 700,
  errorBackoffMs = 2000,
  infoTtlMs = 4000,
  listTtlMs = 1500,
  activityTtlMs = 2000,
} = {}) {
  const known = new Map();   // serial -> last device record (so unplugged devices stay as offline tiles)
  const infoCache = new Map();
  const frames = new Map();
  let listCache = { at: 0, p: null };
  let actCache = { at: 0, p: null };
  let activeRun = null;
  const effectiveRunsDir = () => runsDir || path.join(rootDir, 'snaps', 'runs');

  const overrides = () => loadLabelOverrides(labelsFile);

  function cachedInfo(serial) {
    let e = infoCache.get(serial);
    if (e && (e.p || now() - e.at < infoTtlMs)) return e.p || Promise.resolve(e.v);
    e = e || { at: 0, v: null, p: null };
    infoCache.set(serial, e);
    e.p = deviceInfo(run, serial).then((v) => { e.v = v; e.at = now(); return v; })
      .catch(() => e.v)
      .finally(() => { e.p = null; });
    return e.p;
  }

  async function getListed() {
    if (listCache.p) return listCache.p;
    if (listCache.v && now() - listCache.at < listTtlMs) return listCache.v;
    listCache.p = listDevices(run)
      .then((v) => { listCache = { at: now(), v, p: null }; return v; })
      .catch((err) => { listCache = { at: now(), v: { error: err.message }, p: null }; return listCache.v; });
    return listCache.p;
  }

  async function getDevices() {
    const listed = await getListed();
    const adbError = Array.isArray(listed) ? null : listed.error;
    const rows = Array.isArray(listed) ? listed : [];
    const labels = overrides();
    const seen = new Set();
    const out = [];
    await Promise.all(rows.map(async (d) => {
      seen.add(d.serial);
      const online = d.state === 'device';
      const info = online ? await cachedInfo(d.serial) : null;
      const prev = known.get(d.serial) || {};
      const model = (info && info.model) || d.model.replace(/_/g, ' ') || prev.model || '';
      const rec = {
        serial: d.serial,
        label: labelFor(d.serial, model, labels),
        model,
        manufacturer: (info && info.manufacturer) || prev.manufacturer || null,
        android: (info && info.android) || prev.android || null,
        product: d.product,
        isEmulator: d.isEmulator,
        state: d.state,
        online,
        screen: (info && info.screen) || prev.screen || null,
        battery: online ? (info && info.battery) : (prev.battery || null),
        foreground: online ? (info && info.foreground) : null,
        lastSeen: online ? new Date(now()).toISOString() : (prev.lastSeen || null),
      };
      known.set(d.serial, rec);
    }));
    for (const [serial, prev] of known) {
      if (!seen.has(serial)) known.set(serial, { ...prev, state: 'offline', online: false, foreground: null });
    }
    const order = ['RFCW71FYNNB', 'RF8NA15H1SE', 'emulator-5554', 'emulator-5556'];
    const rank = (s) => { const i = order.indexOf(s); return i < 0 ? 99 : i; };
    for (const rec of known.values()) {
      const f = frames.get(rec.serial);
      out.push({
        ...rec,
        label: labelFor(rec.serial, rec.model, labels),
        frame: f && f.buf ? { id: f.id, at: f.at, width: f.width, height: f.height } : null,
      });
    }
    out.sort((a, b) => rank(a.serial) - rank(b.serial) || a.label.localeCompare(b.label));
    return { generatedAt: new Date(now()).toISOString(), adb: { ok: !adbError, error: adbError || null }, devices: out };
  }

  // Per-device frame cache: one screencap in flight, min interval, short error backoff.
  async function getFrame(serial, { force = false } = {}) {
    let c = frames.get(serial);
    if (!c) { c = { buf: null, id: 0, at: 0, width: 0, height: 0, inflight: null, errAt: 0, error: null }; frames.set(serial, c); }
    const t = now();
    if (c.inflight) { await c.inflight; return c; }
    const rec = known.get(serial);
    const offline = rec && !rec.online;
    if (offline && c.buf) return { ...c, stale: true };
    if (!force && c.buf && t - c.at < minFrameMs) return c;
    if (c.errAt && t - c.errAt < errorBackoffMs) {
      if (c.buf) return { ...c, stale: true };
      throw new Error(c.error || 'device unavailable');
    }
    c.inflight = adbFrame(run, serial).then((buf) => {
      const size = pngSize(buf) || { width: 0, height: 0 };
      Object.assign(c, { buf, at: now(), id: c.id + 1, width: size.width, height: size.height, errAt: 0, error: null });
    }).catch((err) => {
      c.errAt = now(); c.error = (err.stderr || err.message || 'screencap failed').toString().trim();
    }).finally(() => { c.inflight = null; });
    await c.inflight;
    if (c.error && !c.buf) throw new Error(c.error);
    return c.error ? { ...c, stale: true } : c;
  }

  let activityMod;
  async function loadActivity() {
    if (activityMod !== undefined) return activityMod;
    activityMod = null;
    if (fs.existsSync(activityModule)) {
      try { activityMod = await import(pathToFileURL(activityModule).href); } catch (err) { activityMod = { error: err.message }; }
    }
    return activityMod;
  }

  async function getActivity() {
    if (actCache.p) return actCache.p;
    if (actCache.v && now() - actCache.at < activityTtlMs) return actCache.v;
    actCache.p = (async () => {
      if (!known.size) await getDevices();
      const mod = await loadActivity();
      if (!mod || typeof mod.getActivity !== 'function') {
        return { ...emptyActivity(now()), source: mod && mod.error ? 'error' : 'none', ...(mod && mod.error ? { error: mod.error } : {}) };
      }
      try {
        const serials = [...known.keys()];
        const adbText = async (args) => String(await run(args));
        const data = await mod.getActivity({ serials, adb: adbText, now: now() });
        return { ...emptyActivity(now()), ...data, source: 'activity' };
      } catch (err) {
        return { ...emptyActivity(now()), source: 'error', error: err.message };
      }
    })().then((v) => { actCache = { at: now(), v, p: null }; return v; });
    return actCache.p;
  }

  const labelOf = (serial) => {
    const rec = known.get(serial);
    return labelFor(serial, rec && rec.model, overrides());
  };

  async function openScrcpy(serial, { control = false } = {}) {
    const label = labelOf(serial);
    const args = buildScrcpyArgs(serial, label, { control });
    const child = spawn('scrcpy', args, { detached: true, stdio: 'ignore', windowsHide: false });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, argv: ['scrcpy', ...args], label, control: !!control };
  }

  async function screenshot(serial) {
    const label = labelOf(serial);
    const buf = await adbFrame(run, serial);
    const dir = path.join(rootDir, 'snaps', 'wall');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const safe = label.replace(/[^A-Za-z0-9._-]+/g, '_');
    const file = path.join(dir, `${safe}-${stamp}.png`);
    fs.writeFileSync(file, buf);
    return { ok: true, path: file, bytes: buf.length, label };
  }

  function getRuns() {
    return {
      generatedAt: new Date(now()).toISOString(),
      running: Boolean(activeRun),
      active: activeRun ? { flow: activeRun.flow, started: activeRun.started } : null,
      runs: listRuns(effectiveRunsDir()),
    };
  }

  function startRun(flow) {
    if (!isSafeFlowName(flow)) {
      const err = new Error('invalid flow name (expected lowercase letters, digits, hyphens)');
      err.status = 400;
      throw err;
    }
    if (activeRun) {
      const err = new Error(`a run is already in progress (${activeRun.flow})`);
      err.status = 409;
      throw err;
    }
    const runnerPath = path.join(rootDir, 'flow', 'run_flow.py');
    if (!fs.existsSync(runnerPath)) {
      const err = new Error('flow/run_flow.py is not installed yet');
      err.status = 409;
      throw err;
    }
    const args = ['-3', 'flow/run_flow.py', `flow/flows/${flow}.json`, '--serials', 'all'];
    const child = spawn('py', args, { cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const entry = { flow, started: new Date(now()).toISOString(), child };
    activeRun = entry;
    const clear = () => { if (activeRun === entry) activeRun = null; };
    if (child && typeof child.on === 'function') {
      child.on('exit', clear);
      child.on('close', clear);
      child.on('error', clear);
    }
    return { ok: true, flow, started: entry.started, argv: ['py', ...args] };
  }

  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let n = 0; const chunks = [];
      req.on('data', (c) => { n += c.length; if (n < 8192) chunks.push(c); });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') || {}); } catch { resolve({}); }
      });
      req.on('error', () => resolve({}));
    });
  }

  function hostOk(req) {
    const host = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
    const origin = req.headers.origin;
    if (origin) { try { if (!/^(127\.0\.0\.1|localhost)$/.test(new URL(origin).hostname)) return false; } catch { return false; } }
    return true;
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  async function handle(req, res) {
    if (!hostOk(req)) { sendJson(res, 403, { error: 'loopback only' }); return; }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/api/devices') return sendJson(res, 200, await getDevices());
      if (req.method === 'GET' && p === '/api/activity') return sendJson(res, 200, await getActivity());
      if (p === '/api/runs') {
        if (req.method === 'GET') return sendJson(res, 200, getRuns());
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (p === '/api/runs/start') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
        const body = await readBody(req);
        try {
          return sendJson(res, 202, startRun(body.flow));
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
      }
      const runDetail = p.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetail) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        let runId;
        try { runId = decodeURIComponent(runDetail[1]); } catch { return sendJson(res, 400, { error: 'bad run id' }); }
        try {
          const data = readRun(effectiveRunsDir(), runId);
          if (!data) return sendJson(res, 404, { error: 'run not found' });
          return sendJson(res, 200, data);
        } catch (err) {
          if (err.code === 'EINVAL') return sendJson(res, 400, { error: 'bad run id' });
          throw err;
        }
      }
      const runShot = p.match(/^\/runs\/([^/]+)\/([^/]+)\/([^/]+)$/);
      if (runShot) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        let runId, serial, file;
        try {
          runId = decodeURIComponent(runShot[1]);
          serial = decodeURIComponent(runShot[2]);
          file = decodeURIComponent(runShot[3]);
        } catch {
          return sendJson(res, 400, { error: 'bad path' });
        }
        try {
          const full = resolveRunPng(effectiveRunsDir(), runId, serial, file);
          if (!full) return sendJson(res, 404, { error: 'not found' });
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
          return fs.createReadStream(full).pipe(res);
        } catch (err) {
          if (err.code === 'EINVAL') return sendJson(res, 400, { error: 'bad path' });
          throw err;
        }
      }
      const m = p.match(/^\/api\/devices\/([^/]+)\/(frame\.png|scrcpy|screenshot)$/);
      if (m) {
        const serial = decodeURIComponent(m[1]);
        if (!SERIAL_RE.test(serial)) return sendJson(res, 400, { error: 'bad serial' });
        if (m[2] === 'frame.png' && req.method === 'GET') {
          if (!known.size) await getDevices();
          try {
            const f = await getFrame(serial, { force: url.searchParams.has('force') });
            res.writeHead(200, {
              'content-type': 'image/png', 'cache-control': 'no-store',
              'x-frame-id': String(f.id), 'x-frame-at': String(f.at), 'x-frame-stale': f.stale ? '1' : '0',
              'x-frame-width': String(f.width), 'x-frame-height': String(f.height),
              'access-control-expose-headers': 'x-frame-id,x-frame-at,x-frame-stale,x-frame-width,x-frame-height',
            });
            return res.end(f.buf);
          } catch (err) {
            return sendJson(res, 503, { error: err.message });
          }
        }
        if (req.method === 'POST' && m[2] === 'scrcpy') {
          const body = await readBody(req);
          return sendJson(res, 200, await openScrcpy(serial, { control: body.control === true }));
        }
        if (req.method === 'POST' && m[2] === 'screenshot') {
          try { return sendJson(res, 200, await screenshot(serial)); } catch (err) {
            return sendJson(res, 502, { error: (err.stderr || err.message || 'screenshot failed').toString().trim() });
          }
        }
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      if (req.method === 'GET') return serveStatic(req, res, p);
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  const server = http.createServer((req, res) => { handle(req, res); });
  return { server, getDevices, getFrame, getActivity, openScrcpy, screenshot, getRuns, startRun };
}

export function start({ port = Number(process.env.PORT || process.env.WALL_PORT) || 4791, ...opts } = {}) {
  const wall = createWall(opts);
  wall.server.listen(port, '127.0.0.1', () => {
    console.log(`Katoptron Device Wall on http://127.0.0.1:${port}`);
  });
  return wall;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
