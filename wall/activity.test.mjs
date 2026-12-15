import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getActivity, clearActivityCache, parseLogcat, workerLabel, orderMentionsSerial } from './activity.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const LOGCAT = readFileSync(join(here, 'fixtures', 'logcat-e.txt'), 'utf8');
const NOW = Date.parse('2026-12-09T19:30:00Z');
const SERIALS = ['RFCW71FYNNB', 'RF8NA15H1SE', 'emulator-5554', 'emulator-5556'];

function buildDb() {
  const dir = mkdtempSync(join(tmpdir(), 'wall-activity-'));
  const path = join(dir, 'coop.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, assignment TEXT, lifecycle TEXT, updated_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, seq INTEGER, sender TEXT, recipient TEXT, kind TEXT, request TEXT,
      reply_to TEXT, state TEXT, created_at TEXT, updated_at TEXT);
  `);
  const s = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)');
  s.run('w1', 'gemini', 'Worker X1: orchestrate app', 'bound', '2026-12-09T19:29:00.000Z');
  s.run('w2', 'codex', 'Single session helping coop', 'created', '2026-12-09T19:28:00+00:00');
  s.run('w3', 'gemini', 'Worker X3: closed one', 'stopped', '2026-12-09T19:29:00Z');
  s.run('w4', 'gemini', 'Worker X4: gone', 'disconnected', '2026-12-09T19:29:00Z');
  s.run('w5', 'gemini', 'Worker X5: stale', 'bound', '2026-12-08T10:00:00Z');
  const m = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)');
  m.run('o1', 1, 'lead', 'w1', 'delegation', 'Run the gate on the A34 (RFCW71FYNNB)\nplease, long text '.padEnd(300, 'x'), null, 'working', '2026-12-09T19:10:00Z', '2026-12-09T19:20:00Z');
  m.run('o2', 2, 'lead', 'w1', 'delegation', 'Old S20 job', null, 'answered', '2026-12-09T15:00:00Z', '2026-12-09T15:30:00Z');
  m.run('o3', 3, 'lead', 'w2', 'delegation', 'Boot Flip7FE_Main and check main emulator', null, 'answered', '2026-12-09T19:15:00Z', '2026-12-09T19:25:00Z');
  m.run('r1', 4, 'w1', 'lead', 'delegation', 'Reply mentioning RFCW71FYNNB', 'o1', 'delivered', '2026-12-09T19:21:00Z', '2026-12-09T19:21:00Z');
  m.run('o4', 5, 'lead', 'w2', 'delegation', 'Cover pane layout on the cover screen', null, 'delivered', '2026-12-09T19:26:00Z', '2026-12-09T19:26:00Z');
  m.run('o5', 6, 'lead', 'w2', 'delegation', 'S20 job that was cancelled', null, 'cancelled', '2026-12-09T19:26:00Z', '2026-12-09T19:27:00Z');
  m.run('o6', 7, 'lead', 'w2', 'delegation', 'Unrelated order about docs', null, 'working', '2026-12-09T19:27:00Z', '2026-12-09T19:27:30Z');
  db.close();
  return { dir, path };
}

let fx;
beforeEach(() => {
  clearActivityCache();
  if (fx) rmSync(fx.dir, { recursive: true, force: true });
  fx = buildDb();
});

const fakeAdb = (calls = []) => async (args) => {
  calls.push(args);
  return LOGCAT;
};

test('workers: live and recent only, labels derived, newest order attached', async () => {
  const r = await getActivity({ coopDbPath: fx.path, serials: [], adb: fakeAdb(), now: NOW });
  assert.deepEqual(r.workers.map((w) => w.session).sort(), ['w1', 'w2']);
  const w1 = r.workers.find((w) => w.session === 'w1');
  assert.equal(w1.label, 'Worker X1');
  assert.equal(w1.orderId, 'o1');
  assert.equal(w1.state, 'working');
  assert.ok(w1.orderSummary.length <= 140);
  assert.ok(!w1.orderSummary.includes('\n'));
  const w2 = r.workers.find((w) => w.session === 'w2');
  assert.equal(w2.label, 'codex');
  assert.equal(w2.orderId, 'o6'); // newest non-reply order for w2
  assert.equal(r.generatedAt, new Date(NOW).toISOString());
});

test('device mapping: serial and alias, open or recently answered, no replies', async () => {
  const r = await getActivity({ coopDbPath: fx.path, serials: SERIALS, adb: fakeAdb(), now: NOW });
  assert.deepEqual(r.devices.RFCW71FYNNB.orders.map((o) => o.id), ['o1']);
  assert.equal(r.devices.RFCW71FYNNB.orders[0].worker, 'Worker X1');
  assert.deepEqual(r.devices.RF8NA15H1SE.orders, []); // o2 too old, o5 cancelled
  assert.deepEqual(r.devices['emulator-5554'].orders.map((o) => o.id), ['o3']);
  assert.deepEqual(r.devices['emulator-5556'].orders.map((o) => o.id), ['o4']);
});

test('pure helpers', () => {
  assert.equal(workerLabel('Worker X12: foo', 'gemini'), 'Worker X12');
  assert.equal(workerLabel('Single session', 'codex'), 'codex');
  assert.ok(orderMentionsSerial('use a34 phone', 'RFCW71FYNNB'));
  assert.ok(!orderMentionsSerial('A340 thing', 'RFCW71FYNNB'));
});

test('logcat parsing: errors, flutter flags, garbage skipped, last 8 kept', () => {
  const all = parseLogcat(LOGCAT, 100);
  assert.ok(!all.some((r) => r.msg.includes('benign') || r.msg.includes('just a warning')));
  const fl = all.filter((r) => r.flutter);
  assert.equal(fl.length, 2);
  assert.equal(all[0].level, 'E');
  assert.deepEqual(all[0], { ts: '12-09 19:20:01.100', level: 'E', tag: 'AndroidRuntime', msg: 'FATAL EXCEPTION: main' });
  const last = parseLogcat(LOGCAT);
  assert.equal(last.length, 8);
  assert.equal(last.at(-1).tag, 'tag3');
});

test('adb is called read-only with the expected args', async () => {
  const calls = [];
  await getActivity({ coopDbPath: fx.path, serials: ['emulator-5554'], adb: fakeAdb(calls), now: NOW });
  assert.deepEqual(calls[0].slice(0, 6), ['-s', 'emulator-5554', 'logcat', '-d', '-t', '300']);
  assert.ok(!calls[0].some((a) => ['input', 'install', 'shell', 'am'].includes(a)));
});

test('failing and hanging devices yield [] plus error, never throw', async () => {
  const adb = (args) => {
    if (args[1] === 'RFCW71FYNNB') return Promise.reject(new Error('device offline'));
    if (args[1] === 'RF8NA15H1SE') return new Promise(() => {}); // hangs forever
    return Promise.resolve(LOGCAT);
  };
  const t0 = Date.now();
  const r = await getActivity({ coopDbPath: fx.path, serials: SERIALS, adb, now: NOW });
  assert.ok(Date.now() - t0 < 4500);
  assert.deepEqual(r.devices.RFCW71FYNNB.logErrors, []);
  assert.match(r.devices.RFCW71FYNNB.error, /offline/);
  assert.match(r.devices.RF8NA15H1SE.error, /timeout/);
  assert.equal(r.devices['emulator-5554'].error, undefined);
  assert.equal(r.devices['emulator-5554'].logErrors.length, 8);
});

test('2 s cache: second call does not re-run adb', async () => {
  const calls = [];
  const a = await getActivity({ coopDbPath: fx.path, serials: ['emulator-5554'], adb: fakeAdb(calls), now: NOW });
  const b = await getActivity({ coopDbPath: fx.path, serials: ['emulator-5554'], adb: fakeAdb(calls), now: NOW });
  assert.equal(calls.length, 1);
  assert.equal(a, b);
});

test('workers: newest session per label wins; sessions without a recent order are dropped', async () => {
  const db = new DatabaseSync(fx.path);
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('w6', 'gemini', 'Worker X1: older run', 'bound', '2026-12-09T18:00:00Z');
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('w7', 'gemini', 'Worker X8: no orders', 'bound', '2026-12-09T19:29:00Z');
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('w8', 'gemini', 'Worker X9: old order only', 'bound', '2026-12-09T19:29:00Z');
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)').run('o7', 8, 'lead', 'w6', 'delegation', 'older X1 job', null, 'working', '2026-12-09T18:00:00Z', '2026-12-09T18:01:00Z');
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)').run('o8', 9, 'lead', 'w8', 'delegation', 'ancient job', null, 'answered', '2026-12-08T01:00:00Z', '2026-12-08T01:10:00Z');
  db.close();
  const r = await getActivity({ coopDbPath: fx.path, serials: [], adb: fakeAdb(), now: NOW });
  assert.deepEqual(r.workers.map((w) => w.session).sort(), ['w1', 'w2']);
  assert.equal(r.workers.filter((w) => w.label === 'Worker X1').length, 1);
});

test('aliases: bare word "cover" no longer matches; explicit cover/main phrases do', () => {
  const cover = 'emulator-5556';
  assert.ok(!orderMentionsSerial('Fix the cover pane layout and cover the edge cases', cover));
  assert.ok(!orderMentionsSerial('discover the problem', cover));
  assert.ok(orderMentionsSerial('boot Flip7FE_Cover', cover));
  assert.ok(orderMentionsSerial('test on the cover emulator', cover));
  assert.ok(orderMentionsSerial('check the Cover screen', cover));
  assert.ok(orderMentionsSerial('use emulator-5556', cover));
  const main = 'emulator-5554';
  assert.ok(!orderMentionsSerial('main emulation work, the emulator is main', main));
  assert.ok(orderMentionsSerial('use the main emulator', main));
  assert.ok(orderMentionsSerial('Flip7FE_Main', main));
});
