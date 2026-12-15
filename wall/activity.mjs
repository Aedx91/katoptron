// Katoptron Device Wall, slice B: activity feed.
// Reads HODOS coop.db READ-ONLY (orders per worker/device) and device logcat via an injected adb runner.
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';

export const DEFAULT_COOP_DB = 'C:\\Users\\aedxp\\AppData\\Local\\Aedx\\hodos\\coop.db';
export const DEFAULT_ADB = 'C:\\Users\\aedxp\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe';

const WORKER_WINDOW_MS = 12 * 3600 * 1000;
const ANSWERED_WINDOW_MS = 30 * 60 * 1000;
const CACHE_MS = 2000;
const ADB_TIMEOUT_MS = 3000;
const LIVE_LIFECYCLES = new Set(['bound', 'created']);
const DONE_STATES = new Set(['answered', 'closed', 'cancelled', 'canceled']);

// Alias patterns per serial. A serial itself always matches literally.
const ALIASES = {
  RFCW71FYNNB: [/\bA34\b/i],
  RF8NA15H1SE: [/\bS20\b/i],
  'emulator-5554': [/Flip7FE_Main/i, /\bmain emulator\b/i],
  'emulator-5556': [/Flip7FE_Cover/i, /\bcover emulator\b/i, /\bcover screen\b/i],
};

export function defaultAdb(args, { timeout = ADB_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(DEFAULT_ADB, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

function toMs(v) {
  const t = Date.parse(v ?? '');
  return Number.isFinite(t) ? t : 0;
}

export function summarize(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
}

export function workerLabel(assignment, provider) {
  const m = /^\s*(Worker\s+X\d+)/i.exec(assignment ?? '');
  return m ? m[1].replace(/\s+/, ' ').replace(/x/i, 'X') : provider;
}

export function orderMentionsSerial(request, serial) {
  const text = String(request ?? '');
  if (text.toLowerCase().includes(serial.toLowerCase())) return true;
  return (ALIASES[serial] ?? []).some((re) => re.test(text));
}

// threadtime: "MM-DD HH:MM:SS.mmm  PID  TID L Tag     : message"
const THREADTIME = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\s+\d+\s+\d+\s+([VDIWEFA])\s+(.*?)\s*:\s?(.*)$/;

export function parseLogcat(out, keep = 8) {
  const rows = [];
  for (const line of String(out ?? '').split(/\r?\n/)) {
    const m = THREADTIME.exec(line);
    if (!m) continue;
    const [, ts, level, tag, msg] = m;
    const isFlutter = tag.toLowerCase() === 'flutter';
    if (isFlutter) {
      if (!/Exception|overflowed/.test(msg)) continue;
      rows.push({ ts, level, tag, msg, flutter: true });
    } else if (level === 'E' || level === 'F') {
      rows.push({ ts, level, tag, msg });
    }
  }
  return rows.slice(-keep);
}

async function readLogs(adb, serial) {
  try {
    const run = adb(['-s', serial, 'logcat', '-d', '-t', '300', '*:E', 'flutter:I'], { timeout: ADB_TIMEOUT_MS });
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`adb timeout after ${ADB_TIMEOUT_MS} ms`)), ADB_TIMEOUT_MS);
    });
    try {
      return { logErrors: parseLogcat(await Promise.race([run, timeout])) };
    } finally {
      clearTimeout(timer);
      run.catch(() => {});
    }
  } catch (e) {
    return { logErrors: [], error: String(e?.message ?? e) };
  }
}

function readDb(coopDbPath, nowMs) {
  const db = new DatabaseSync(coopDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    const sessions = db.prepare('SELECT id, provider, assignment, lifecycle, updated_at FROM sessions').all();
    const orders = db
      .prepare(
        "SELECT id, recipient, request, state, created_at, updated_at FROM messages " +
          "WHERE reply_to IS NULL AND kind != 'reply' ORDER BY created_at DESC LIMIT 400",
      )
      .all();
    return { sessions, orders };
  } finally {
    db.close();
  }
}

async function compute({ coopDbPath, serials, adb, now }) {
  const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.now();
  const { sessions, orders } = readDb(coopDbPath, nowMs);

  const labels = new Map();
  const newestByLabel = new Map();
  for (const s of sessions) {
    const label = workerLabel(s.assignment, s.provider);
    labels.set(s.id, label);
    if (!LIVE_LIFECYCLES.has(s.lifecycle)) continue;
    if (nowMs - toMs(s.updated_at) > WORKER_WINDOW_MS) continue;
    const prev = newestByLabel.get(label);
    if (!prev || toMs(s.updated_at) > toMs(prev.updated_at)) newestByLabel.set(label, s);
  }
  const workers = [];
  for (const [label, s] of newestByLabel) {
    const order = orders.find((o) => o.recipient === s.id); // newest first
    // a session with no order in the last 12 h is a leftover, not a worker
    if (!order || nowMs - Math.max(toMs(order.updated_at), toMs(order.created_at)) > WORKER_WINDOW_MS) continue;
    workers.push({
      session: s.id,
      provider: s.provider,
      label,
      state: order.state,
      orderId: order.id,
      orderSummary: summarize(order.request),
      updatedAt: s.updated_at,
    });
  }
  workers.sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt));

  const relevant = orders.filter((o) => {
    if (!DONE_STATES.has(o.state)) return true;
    return o.state === 'answered' && nowMs - toMs(o.updated_at) <= ANSWERED_WINDOW_MS;
  });

  const devices = {};
  await Promise.all(
    serials.map(async (serial) => {
      const mine = relevant
        .filter((o) => orderMentionsSerial(o.request, serial))
        .map((o) => ({
          id: o.id,
          worker: labels.get(o.recipient) ?? o.recipient,
          state: o.state,
          summary: summarize(o.request),
          updatedAt: o.updated_at,
        }));
      devices[serial] = { orders: mine, ...(await readLogs(adb, serial)) };
    }),
  );

  return { generatedAt: new Date(nowMs).toISOString(), workers, devices };
}

const cache = new Map();

export async function getActivity({ coopDbPath = DEFAULT_COOP_DB, serials = [], adb = defaultAdb, now } = {}) {
  const key = `${coopDbPath}|${[...serials].sort().join(',')}`;
  const hit = cache.get(key);
  const t = Date.now();
  if (hit && t - hit.at < CACHE_MS) return hit.promise;
  const promise = compute({ coopDbPath, serials, adb, now });
  cache.set(key, { at: t, promise });
  promise.catch(() => cache.delete(key));
  return promise;
}

export function clearActivityCache() {
  cache.clear();
}
