import test from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listRuns, readRun, resolveRunPng,
  isSafeRunId, isSafeSerial, isSafePngName, isSafeFlowName,
} from './runs.mjs';
import { createWall } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_RUNS = path.join(HERE, 'fixtures', 'runs');

test('listRuns returns newest first and caps at 20', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-runs-'));
  try {
    for (let i = 0; i < 25; i++) {
      const id = `run-${String(i).padStart(2, '0')}`;
      const sub = path.join(dir, id);
      fs.mkdirSync(sub, { recursive: true });
      const started = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      fs.writeFileSync(path.join(sub, 'run.json'), JSON.stringify({
        run_id: id,
        flow: 'us-signed-in-smoke',
        started,
        ended: started,
        status: i % 2 === 0 ? 'pass' : 'fail',
        devices: [],
      }));
    }
    const runs = listRuns(dir);
    assert.equal(runs.length, 20);
    assert.equal(runs[0].run_id, 'run-24');
    assert.equal(runs[19].run_id, 'run-05');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fixture listRuns and readRun merge device result.json shapes', () => {
  const runs = listRuns(FIXTURE_RUNS);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].run_id, '2026-12-15T06-00-00Z-us-signed-in-smoke');
  assert.equal(runs[1].run_id, '2026-12-14T22-15-00Z-us-guest-smoke');

  const detail = readRun(FIXTURE_RUNS, runs[0].run_id);
  assert.equal(detail.flow, 'us-signed-in-smoke');
  assert.equal(detail.status, 'fail');
  assert.equal(detail.devices.length, 2);

  const passPhone = detail.devices.find((d) => d.serial === 'RFCW71FYNNB');
  assert.equal(passPhone.model, 'SM-A346M');
  assert.equal(passPhone.status, 'pass');
  assert.equal(passPhone.steps.length, 5);
  assert.equal(passPhone.steps_passed, 5);
  assert.equal(passPhone.logcat_errors, 0);

  const failPhone = detail.devices.find((d) => d.serial === 'RF8NA15H1SE');
  assert.equal(failPhone.model, 'SM-N985F');
  assert.equal(failPhone.status, 'fail');
  assert.equal(failPhone.steps.length, 5);
  assert.equal(failPhone.steps[2].status, 'fail');
  assert.match(failPhone.steps[2].error, /Timeout waiting/);
  assert.equal(failPhone.steps[3].status, 'skip');
  assert.equal(failPhone.logcat_errors, 2);
});

test('path-traversal and unsafe names are rejected', () => {
  assert.equal(isSafeRunId('../etc'), false);
  assert.equal(isSafeRunId('a/b'), false);
  assert.equal(isSafeRunId('a\\b'), false);
  assert.equal(isSafeRunId('..'), false);
  assert.equal(isSafeRunId('.hidden'), false);
  assert.equal(isSafeSerial('..'), false);
  assert.equal(isSafeSerial('a/b'), false);
  assert.equal(isSafePngName('../secret.png'), false);
  assert.equal(isSafePngName('result.json'), false);
  assert.equal(isSafePngName('01-launch.png'), true);
  assert.equal(isSafeFlowName('us-signed-in-smoke'), true);
  assert.equal(isSafeFlowName('../evil'), false);
  assert.equal(isSafeFlowName('UPPER'), false);

  assert.throws(() => readRun(FIXTURE_RUNS, '../runs'), { code: 'EINVAL' });
  assert.throws(() => resolveRunPng(FIXTURE_RUNS, '2026-12-15T06-00-00Z-us-signed-in-smoke', 'RFCW71FYNNB', 'result.json'), { code: 'EINVAL' });
  assert.throws(() => resolveRunPng(FIXTURE_RUNS, '2026-12-15T06-00-00Z-us-signed-in-smoke', '..', '01-launch-app.png'), { code: 'EINVAL' });
});

test('HTTP /api/runs, /api/runs/:id, /runs/:id/:serial/:file.png and traversal rejection', async () => {
  const wall = createWall({
    run: async () => 'List of devices attached\n',
    runsDir: FIXTURE_RUNS,
    activityModule: path.join(os.tmpdir(), 'nonexistent-activity.mjs'),
  });
  await new Promise((r) => wall.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${wall.server.address().port}`;
  try {
    const listRes = await fetch(`${base}/api/runs`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.runs.length, 2);
    assert.equal(list.running, false);

    const id = list.runs[0].run_id;
    const detRes = await fetch(`${base}/api/runs/${id}`);
    assert.equal(detRes.status, 200);
    const det = await detRes.json();
    assert.equal(det.devices.length, 2);

    const pngRes = await fetch(`${base}/runs/${id}/RFCW71FYNNB/01-launch-app.png`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await pngRes.arrayBuffer());
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Non-PNG and traversal must be rejected.
    assert.equal((await fetch(`${base}/runs/${id}/RFCW71FYNNB/result.json`)).status, 400);
    assert.equal((await fetch(`${base}/runs/..%2fruns/RFCW71FYNNB/01-launch-app.png`)).status, 400);
    assert.equal((await fetch(`${base}/api/runs/..%2fserver`)).status, 400);
    assert.equal((await fetch(`${base}/api/runs/does-not-exist`)).status, 404);
  } finally {
    wall.server.close();
  }
});

test('POST /api/runs/start returns 409 when runner missing, spawns when present, and 409 while busy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-start-'));
  const spawned = [];
  let currentChild = null;
  const fakeSpawn = (cmd, args, opts) => {
    currentChild = new EventEmitter();
    spawned.push({ cmd, args, opts, child: currentChild });
    return currentChild;
  };
  const wall = createWall({
    run: async () => 'List of devices attached\n',
    spawn: fakeSpawn,
    rootDir: dir,
    runsDir: FIXTURE_RUNS,
    activityModule: path.join(dir, 'missing.mjs'),
  });
  await new Promise((r) => wall.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${wall.server.address().port}`;
  try {
    // Invalid flow name -> 400
    const bad = await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: '../bad' }),
    });
    assert.equal(bad.status, 400);

    // Runner missing -> 409 with clear message
    const missing = await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: 'us-signed-in-smoke' }),
    });
    assert.equal(missing.status, 409);
    const missingBody = await missing.json();
    assert.match(missingBody.error, /run_flow\.py/);
    assert.equal(spawned.length, 0);

    // Create flow/run_flow.py -> start succeeds (202)
    fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'flow', 'run_flow.py'), '# stub\n');

    const ok = await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: 'us-signed-in-smoke' }),
    });
    assert.equal(ok.status, 202);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, 'py');
    assert.deepEqual(spawned[0].args, ['-3', 'flow/run_flow.py', 'flow/flows/us-signed-in-smoke.json', '--serials', 'all']);
    assert.equal(spawned[0].opts.cwd, dir);

    // Second start while running -> 409 busy
    const busy = await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: 'us-signed-in-smoke' }),
    });
    assert.equal(busy.status, 409);
    const busyBody = await busy.json();
    assert.match(busyBody.error, /already in progress/i);

    // Once child exits, starting again succeeds
    currentChild.emit('exit', 0);
    const after = await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: 'us-signed-in-smoke' }),
    });
    assert.equal(after.status, 202);
    assert.equal(spawned.length, 2);
    currentChild.emit('exit', 0);
  } finally {
    wall.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
