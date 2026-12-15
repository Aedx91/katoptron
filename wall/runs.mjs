// Katoptron Device Wall: scripted QA runs reader and path guards. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';

export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const PNG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.png$/i;
export const FLOW_NAME_RE = /^[a-z0-9-]{1,64}$/;

export function isSafeRunId(id) {
  return typeof id === 'string' && RUN_ID_RE.test(id) && !id.includes('..');
}

export function isSafeSerial(serial) {
  return typeof serial === 'string' && SERIAL_RE.test(serial) && serial !== '.' && !serial.includes('..');
}

export function isSafePngName(file) {
  return typeof file === 'string' && PNG_NAME_RE.test(file) && !file.includes('..');
}

export function isSafeFlowName(flow) {
  return typeof flow === 'string' && FLOW_NAME_RE.test(flow);
}

function inside(baseDir, target) {
  const base = path.resolve(baseDir);
  const full = path.resolve(target);
  return full === base || full.startsWith(base + path.sep);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function listRuns(dir, { limit = 20 } = {}) {
  if (!dir || !fs.existsSync(dir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const runs = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isSafeRunId(ent.name)) continue;
    const runFile = path.join(dir, ent.name, 'run.json');
    if (!inside(dir, runFile)) continue;
    const data = readJsonSafe(runFile);
    if (!data || typeof data !== 'object') continue;
    runs.push({
      run_id: typeof data.run_id === 'string' && isSafeRunId(data.run_id) ? data.run_id : ent.name,
      flow: typeof data.flow === 'string' ? data.flow : '',
      started: typeof data.started === 'string' ? data.started : null,
      ended: typeof data.ended === 'string' ? data.ended : null,
      status: typeof data.status === 'string' ? data.status : 'unknown',
      devices: Array.isArray(data.devices) ? data.devices : [],
    });
  }
  runs.sort((a, b) => {
    const ta = a.started ? Date.parse(a.started) : NaN;
    const tb = b.started ? Date.parse(b.started) : NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1;
    if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1;
    return b.run_id.localeCompare(a.run_id);
  });
  return runs.slice(0, Math.max(0, limit));
}

export function readRun(dir, runId) {
  if (!isSafeRunId(runId)) {
    const err = new Error('invalid run id');
    err.code = 'EINVAL';
    throw err;
  }
  if (!dir) return null;
  const runDir = path.join(dir, runId);
  if (!inside(dir, runDir)) {
    const err = new Error('invalid run id');
    err.code = 'EINVAL';
    throw err;
  }
  const runFile = path.join(runDir, 'run.json');
  const data = readJsonSafe(runFile);
  if (!data || typeof data !== 'object') return null;

  const summaryBySerial = new Map();
  const order = [];
  for (const d of Array.isArray(data.devices) ? data.devices : []) {
    if (!d || !isSafeSerial(d.serial)) continue;
    summaryBySerial.set(d.serial, d);
    order.push(d.serial);
  }

  // Also include any device folders with result.json not yet in run.json.
  try {
    for (const ent of fs.readdirSync(runDir, { withFileTypes: true })) {
      if (ent.isDirectory() && isSafeSerial(ent.name) && !summaryBySerial.has(ent.name)) {
        const rf = path.join(runDir, ent.name, 'result.json');
        if (inside(runDir, rf) && fs.existsSync(rf)) order.push(ent.name);
      }
    }
  } catch { /* ignore */ }

  const devices = order.map((serial) => {
    const base = summaryBySerial.get(serial) || { serial };
    const resultFile = path.join(runDir, serial, 'result.json');
    const detail = inside(runDir, resultFile) ? readJsonSafe(resultFile) : null;
    const rawSteps = detail && Array.isArray(detail.steps) ? detail.steps : [];
    const steps = rawSteps.map((s, idx) => ({
      i: typeof s.i === 'number' ? s.i : idx,
      name: typeof s.name === 'string' ? s.name : `step-${idx + 1}`,
      action: typeof s.action === 'string' ? s.action : '',
      status: typeof s.status === 'string' ? s.status : 'unknown',
      ms: typeof s.ms === 'number' ? s.ms : null,
      shot: typeof s.shot === 'string' && isSafePngName(s.shot) ? s.shot : null,
      error: typeof s.error === 'string' && s.error ? s.error : null,
    }));
    const passed = steps.length ? steps.filter((s) => s.status === 'pass').length : (base.steps_passed ?? 0);
    const total = steps.length || (base.steps_total ?? 0);
    return {
      serial,
      model: (detail && detail.model) || base.model || serial,
      size: (detail && detail.size) || null,
      flow: (detail && detail.flow) || data.flow || '',
      status: (detail && detail.status) || base.status || 'unknown',
      started: (detail && detail.started) || data.started || null,
      ended: (detail && detail.ended) || data.ended || null,
      steps_total: base.steps_total ?? total,
      steps_passed: base.steps_passed ?? passed,
      logcat_errors: detail && typeof detail.logcat_errors === 'number' ? detail.logcat_errors : 0,
      steps,
    };
  });

  return {
    run_id: typeof data.run_id === 'string' && isSafeRunId(data.run_id) ? data.run_id : runId,
    flow: typeof data.flow === 'string' ? data.flow : '',
    started: typeof data.started === 'string' ? data.started : null,
    ended: typeof data.ended === 'string' ? data.ended : null,
    status: typeof data.status === 'string' ? data.status : 'unknown',
    devices,
  };
}

export function resolveRunPng(dir, runId, serial, file) {
  if (!isSafeRunId(runId) || !isSafeSerial(serial) || !isSafePngName(file)) {
    const err = new Error('invalid run asset path');
    err.code = 'EINVAL';
    throw err;
  }
  if (!dir) return null;
  const target = path.join(dir, runId, serial, file);
  if (!inside(dir, target)) {
    const err = new Error('invalid run asset path');
    err.code = 'EINVAL';
    throw err;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
  return target;
}
