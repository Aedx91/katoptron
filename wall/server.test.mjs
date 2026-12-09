import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  parseDevices, parseProps, parseWmSize, parseBattery, parseFocus, labelFor, deviceInfo, frame, buildScrcpyArgs,
} from './adb.mjs';
import { createWall, emptyActivity } from './server.mjs';

const DEVICES = `List of devices attached
* daemon started successfully
RFCW71FYNNB            device product:a34xub model:SM_A346M device:a34x transport_id:1
emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:10
R58W30LQ6PK            unauthorized transport_id:7

`;

const PNG = (w, h) => {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
};

function fakeRun(extra = {}) {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push(args);
    const k = args.join(' ');
    if (extra[k]) return extra[k](args, opts);
    if (k === 'devices -l') return DEVICES;
    if (k.endsWith('shell getprop')) return '[ro.product.manufacturer]: [samsung]\n[ro.product.model]: [SM-A346M]\n[ro.build.version.release]: [16]\n';
    if (k.endsWith('shell wm size')) return 'Physical size: 1080x2340\nOverride size: 1080x2400\n';
    if (k.endsWith('shell dumpsys battery')) return 'Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  status: 2\n  level: 83\n';
    if (k.includes('dumpsys window')) return '  mCurrentFocus=Window{1a2b3c u0 com.aedx.carmy/com.aedx.carmy.MainActivity}\n';
    if (k.endsWith('exec-out screencap -p')) return Buffer.concat([Buffer.from('[Warning] Multiple displays\n'), PNG(1080, 2340)]);
    throw new Error(`unexpected adb call: ${k}`);
  };
  return { run, calls };
}

test('parseDevices handles emulator, unauthorized and daemon noise', () => {
  const d = parseDevices(DEVICES);
  assert.equal(d.length, 3);
  assert.deepEqual(d.map((x) => [x.serial, x.state, x.isEmulator]), [
    ['RFCW71FYNNB', 'device', false], ['emulator-5554', 'device', true], ['R58W30LQ6PK', 'unauthorized', false],
  ]);
  assert.equal(d[0].model, 'SM_A346M');
  assert.equal(d[2].model, '');
});

test('deviceInfo parsing', async () => {
  const { run } = fakeRun();
  const i = await deviceInfo(run, 'RFCW71FYNNB');
  assert.equal(i.manufacturer, 'samsung');
  assert.equal(i.model, 'SM-A346M');
  assert.equal(i.android, '16');
  assert.deepEqual(i.screen, { width: 1080, height: 2400 });
  assert.deepEqual(i.battery, { level: 83, status: 2, plugged: true, charging: true });
  assert.deepEqual(i.foreground, { package: 'com.aedx.carmy', activity: 'com.aedx.carmy.MainActivity' });
  assert.equal(parseFocus('mCurrentFocus=null'), null);
  assert.equal(parseWmSize('Physical size: 720x748').width, 720);
  assert.equal(parseProps('[a.b]: [c d]\n')['a.b'], 'c d');
  assert.equal(parseBattery('nothing'), null);
});

test('label mapping and overrides', () => {
  assert.equal(labelFor('RFCW71FYNNB', 'x'), 'A34');
  assert.equal(labelFor('RF8NA15H1SE', 'x'), 'S20');
  assert.equal(labelFor('emulator-5554', ''), 'Flip7 FE Main');
  assert.equal(labelFor('emulator-5556', ''), 'Flip7 FE Cover');
  assert.equal(labelFor('ZZZ', 'Redmi_13'), 'Redmi 13');
  assert.equal(labelFor('ZZZ', ''), 'ZZZ');
  assert.equal(labelFor('RFCW71FYNNB', 'x', { RFCW71FYNNB: 'Lab A' }), 'Lab A');
});

test('frame strips a text warning before the PNG and rejects non-PNG', async () => {
  const { run } = fakeRun();
  const b = await frame(run, 'emulator-5554');
  assert.equal(b.readUInt32BE(20), 2340);
  await assert.rejects(frame(async () => Buffer.from('error: closed'), 'x'), /not a PNG/);
});

test('frame cache: dedupes in-flight, honours min interval, backs off after errors', async () => {
  let t = 1000;
  const { run, calls } = fakeRun();
  const wall = createWall({ run, now: () => t });
  await wall.getDevices();
  const shots = () => calls.filter((c) => c.includes('screencap')).length;
  const [a, b] = await Promise.all([wall.getFrame('RFCW71FYNNB'), wall.getFrame('RFCW71FYNNB')]);
  assert.equal(shots(), 1);
  assert.equal(a.id, b.id);
  t += 300;
  await wall.getFrame('RFCW71FYNNB');
  assert.equal(shots(), 1, 'within 700 ms serves the cache');
  t += 500;
  const c = await wall.getFrame('RFCW71FYNNB');
  assert.equal(shots(), 2);
  assert.equal(c.id, 2);
  assert.equal(c.width, 1080);
  wall.server.close();
});

test('frame errors: stale frame is served and retries are backed off', async () => {
  let t = 0; let fail = false;
  const { run, calls } = fakeRun({
    '-s emulator-5554 exec-out screencap -p': async () => { if (fail) throw new Error('device offline'); return PNG(720, 748); },
  });
  const wall = createWall({ run, now: () => t });
  await wall.getDevices();
  await wall.getFrame('emulator-5554');
  fail = true; t += 1000;
  const s = await wall.getFrame('emulator-5554');
  assert.equal(s.stale, true);
  const n = calls.length; t += 500;
  await wall.getFrame('emulator-5554');
  assert.equal(calls.length, n, 'no adb call inside the error backoff');
  wall.server.close();
});

test('HTTP: /api/devices, /api/activity fallback, frame.png, loopback guard', async () => {
  const { run } = fakeRun();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-'));
  const wall = createWall({ run, rootDir: dir, activityModule: path.join(dir, 'missing.mjs') });
  await new Promise((r) => wall.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${wall.server.address().port}`;
  try {
    const dev = await (await fetch(`${base}/api/devices`)).json();
    assert.equal(dev.devices.length, 3);
    const a34 = dev.devices.find((d) => d.serial === 'RFCW71FYNNB');
    assert.equal(a34.label, 'A34');
    assert.equal(a34.online, true);
    assert.equal(a34.battery.level, 83);
    const un = dev.devices.find((d) => d.serial === 'R58W30LQ6PK');
    assert.equal(un.state, 'unauthorized');
    assert.equal(un.online, false);

    const act = await (await fetch(`${base}/api/activity`)).json();
    assert.deepEqual(Object.keys(act).sort(), ['devices', 'generatedAt', 'source', 'workers']);
    assert.deepEqual(act.workers, []);
    assert.deepEqual(act.devices, {});
    assert.deepEqual(Object.keys(emptyActivity()).sort(), ['devices', 'generatedAt', 'workers']);

    const fr = await fetch(`${base}/api/devices/RFCW71FYNNB/frame.png`);
    assert.equal(fr.status, 200);
    assert.equal(fr.headers.get('content-type'), 'image/png');
    assert.equal(fr.headers.get('x-frame-width'), '1080');

    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/api/devices`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 403, 'non-loopback Host header is refused');

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.equal((await fetch(`${base}/..%2fserver.mjs`)).status, 404);
  } finally { wall.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('activity module is called when present', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-'));
  const mod = path.join(dir, 'activity.mjs');
  fs.writeFileSync(mod, 'export async function getActivity({serials}){ return { generatedAt: "t", workers: [{session:"s"}], devices: {[serials[0]]:{orders:[],logErrors:[]}} }; }');
  const { run } = fakeRun();
  const wall = createWall({ run, rootDir: dir, activityModule: mod });
  await wall.getDevices();
  const a = await wall.getActivity();
  assert.equal(a.workers.length, 1);
  assert.equal(a.source, 'activity');
  wall.server.close(); fs.rmSync(dir, { recursive: true, force: true });
});

test('scrcpy action: view-only by default, control only when asked', async () => {
  assert.deepEqual(buildScrcpyArgs('RFCW71FYNNB', 'A34'), ['-s', 'RFCW71FYNNB', '--window-title', 'Katoptron: A34', '--no-control']);
  assert.ok(!buildScrcpyArgs('x', 'y', { control: true }).includes('--no-control'));
  const spawned = [];
  const { run } = fakeRun();
  const wall = createWall({ run, spawn: (cmd, args, o) => { spawned.push([cmd, args, o]); return { on() {}, unref() {} }; } });
  await wall.getDevices();
  const r = await wall.openScrcpy('emulator-5554');
  assert.deepEqual(spawned[0][0], 'scrcpy');
  assert.deepEqual(spawned[0][1], ['-s', 'emulator-5554', '--window-title', 'Katoptron: Flip7 FE Main', '--no-control']);
  assert.equal(spawned[0][2].detached, true);
  assert.equal(r.control, false);
  await wall.openScrcpy('emulator-5554', { control: true });
  assert.ok(!spawned[1][1].includes('--no-control'));
  wall.server.close();
});

test('screenshot action writes a PNG under snaps/wall', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-'));
  const { run } = fakeRun();
  const wall = createWall({ run, rootDir: dir });
  await wall.getDevices();
  const r = await wall.screenshot('RFCW71FYNNB');
  assert.ok(r.path.startsWith(path.join(dir, 'snaps', 'wall', 'A34-')));
  assert.ok(fs.existsSync(r.path));
  wall.server.close(); fs.rmSync(dir, { recursive: true, force: true });
});
