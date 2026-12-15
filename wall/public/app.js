// Katoptron Device Wall client. No dependencies.
const $ = (id) => document.getElementById(id);
const stage = $('stage'), runsView = $('runsView'), panel = $('panel'), toastEl = $('toast');
const GAP = 10, UNDER_H = 26, SIDE_W = 200, SIDE_GAP = 10, STRIP_W = 150;
const POLL_MS = 3000, RUN_POLL_MS = 2000;

// ---- persisted UI state ----
const store = {
  load() { try { return JSON.parse(localStorage.getItem('katoptron.wall') || '{}') || {}; } catch { return {}; } },
  save(s) { try { localStorage.setItem('katoptron.wall', JSON.stringify(s)); } catch { /* storage blocked */ } },
};
const urlLayout = new URLSearchParams(location.search).get('layout');
const ui = { layout: 'grid', panel: true, focus: null, runId: null, ...store.load() };
if (urlLayout && ['grid', '2x2', 'row', 'focus', 'runs'].includes(urlLayout)) ui.layout = urlLayout;
const persist = () => store.save({ layout: ui.layout, panel: ui.panel, focus: ui.focus, runId: ui.runId });

// ---- state ----
let devices = [];
let activity = { workers: [], devices: {} };
let runsState = { runs: [], running: false, active: null, selected: null };
let runPollTimer = null;
const tiles = new Map(); // serial -> { el, parts, aspect, loop, frames: [], lastId, hasFrame }

// ---- helpers ----
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function toast(msg, bad = false) {
  toastEl.textContent = msg; toastEl.className = 'toast' + (bad ? ' bad' : ''); toastEl.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { toastEl.hidden = true; }, 5000);
}
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const shortPkg = (fg) => (fg ? fg.package : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitVisible = () => new Promise((r) => {
  if (!document.hidden) return r();
  const h = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', h); r(); } };
  document.addEventListener('visibilitychange', h);
});

// ---- tile construction ----
const ICONS = {
  scrcpy: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="8.5" rx="1.2"/><path d="M5.5 14h5M8 11.5V14"/></svg>',
  shot: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.2h2.6l1-1.7h4.8l1 1.7H14v7.3H2z"/><circle cx="8" cy="8.7" r="2.2"/></svg>',
  focus: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"/></svg>',
};
function iconButton(kind, label) {
  const b = el('button', 'btn'); b.type = 'button';
  b.setAttribute('aria-label', label); b.title = label;
  const i = el('span', 'ico'); i.innerHTML = ICONS[kind]; // static markup defined above
  b.append(i, el('span', 'lbl', label));
  return b;
}

function makeTile(serial) {
  const root = el('article', 'tile');
  root.dataset.serial = serial;
  const cell = el('div', 'cell');
  const screen = el('div', 'screen');
  const img = el('img'); img.alt = ''; img.hidden = true;
  const ph = el('div', 'ph', 'Waiting for first frame');
  const tag = el('span', 'tag'); tag.hidden = true;
  const badges = el('div', 'badges');
  const actions = el('div', 'actions');
  const bScrcpy = iconButton('scrcpy', 'Open scrcpy');
  const bShot = iconButton('shot', 'Screenshot');
  const bFocus = iconButton('focus', 'Focus');
  actions.append(bScrcpy, bShot, bFocus);
  screen.append(img, ph, tag, badges, actions);

  const info = el('div', 'info');
  const line = el('div', 'line');
  const dot = el('span', 'dot');
  const name = el('h3');
  const state = el('span', 'state');
  const meta = el('span', 'meta');
  const fps = el('span', 'fps', '');
  line.append(dot, name, state, meta, fps);
  const detail = el('div', 'detail');
  const fModel = el('div'), fScreen = el('div'), fFg = el('div');
  const chips = el('ul', 'chips');
  const errs = el('div', 'errs');
  const side = el('div', 'side-actions');
  detail.append(fModel, fScreen, fFg, chips, errs, side);
  info.append(line, detail);
  cell.append(screen, info);
  root.append(cell);
  stage.append(root);

  const t = { serial, el: root, aspect: 0.5, frames: [], lastId: 0, hasFrame: false, alive: true, mode: 'under', d: null,
    p: { info, dot, name, state, meta, fps, screen, img, ph, tag, badges, actions, side, fModel, fScreen, fFg, chips, errs, bScrcpy, bShot, bFocus } };
  bScrcpy.addEventListener('click', () => act(t, 'scrcpy', bScrcpy, { control: $('control').checked }));
  bShot.addEventListener('click', () => act(t, 'screenshot', bShot));
  bFocus.addEventListener('click', () => { ui.focus = serial; ui.layout = 'focus'; persist(); syncToolbar(); layout(); });
  root.addEventListener('click', (e) => {
    if (ui.layout === 'focus' && ui.focus !== serial && !e.target.closest('button')) { ui.focus = serial; persist(); layout(); }
  });
  frameLoop(t);
  return t;
}

async function act(t, what, btn, body = {}) {
  btn.disabled = true;
  try {
    const r = await fetch(`/api/devices/${encodeURIComponent(t.serial)}/${what}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    toast(what === 'scrcpy'
      ? `scrcpy opened for ${j.label} (${j.control ? 'control on' : 'view-only'})`
      : `Saved ${j.path}`);
  } catch (err) {
    toast(`${what} failed: ${err.message}`, true);
  } finally { btn.disabled = false; }
}

// ---- live frames ----
async function frameLoop(t) {
  let url = null;
  while (t.alive) {
    await waitVisible();
    const started = performance.now();
    let delay = 700;
    try {
      const r = await fetch(`/api/devices/${encodeURIComponent(t.serial)}/frame.png`, { cache: 'no-store' });
      if (r.ok) {
        const id = Number(r.headers.get('x-frame-id'));
        const stale = r.headers.get('x-frame-stale') === '1';
        if (id !== t.lastId) {
          const blob = await r.blob();
          const next = URL.createObjectURL(blob);
          t.p.img.src = next;
          if (url) URL.revokeObjectURL(url);
          url = next; t.lastId = id; t.hasFrame = true;
          const w = Number(r.headers.get('x-frame-width')), h = Number(r.headers.get('x-frame-height'));
          if (w && h && Math.abs(w / h - t.aspect) > 0.001) { t.aspect = w / h; layout(); }
          if (!stale) { t.frames.push(Date.now()); }
          t.p.img.hidden = false; t.p.ph.hidden = true;
        }
        t.stale = stale;
        if (stale) delay = 4000;
      } else { t.stale = true; delay = 4000; await r.text(); }
    } catch { delay = 4000; }
    const cutoff = Date.now() - 5000;
    t.frames = t.frames.filter((x) => x > cutoff);
    t.p.fps.textContent = t.stale ? '' : (t.frames.length > 1 ? `${((t.frames.length - 1) / ((t.frames[t.frames.length - 1] - t.frames[0]) / 1000)).toFixed(1)} fps` : '');
    await sleep(Math.max(0, delay - (performance.now() - started)));
  }
}

// ---- rendering device data ----
function renderDevice(t, d) {
  const p = t.p;
  const online = d.online;
  t.d = d;
  t.el.dataset.state = d.state;
  t.el.classList.toggle('dim', !online);
  p.name.textContent = d.label;
  p.name.title = `${d.label} (${d.serial})`;
  p.state.textContent = online ? '' : (d.state === 'unauthorized' ? 'Unauthorized' : d.state === 'offline' ? 'Offline' : d.state);
  if (d.screen && !t.hasFrame) t.aspect = d.screen.width / d.screen.height;
  const bat = d.battery ? `${d.battery.level}%${d.battery.charging ? '+' : ''}` : '';
  const pkg = d.foreground ? d.foreground.package.split('.').slice(-1)[0] : '';
  p.meta.textContent = [bat, pkg].filter(Boolean).join('  ');
  p.meta.title = d.foreground ? `${d.foreground.package}/${d.foreground.activity}` : '';
  const model = [d.manufacturer, d.model].filter(Boolean).join(' ') || 'Unknown model';
  p.fModel.replaceChildren(); p.fModel.append(model, ' ', el('b', '', d.serial));
  p.fScreen.textContent = [`Android ${d.android || '?'}`, d.screen ? `${d.screen.width}x${d.screen.height}` : null,
    d.battery ? `Battery ${d.battery.level}%${d.battery.charging ? ' charging' : ''}` : 'Battery unknown'].filter(Boolean).join('  |  ');
  p.fFg.textContent = d.foreground ? `Foreground ${d.foreground.package}` : 'Foreground unknown';
  p.tag.hidden = online;
  p.tag.textContent = online ? '' : (d.state === 'unauthorized' ? 'Unauthorized: accept the prompt on the device' : 'Offline: last frame');
  p.ph.textContent = online ? 'Waiting for first frame' : 'No frame captured yet';
  p.bScrcpy.disabled = p.bShot.disabled = !online;
}

function renderActivityOnTile(t) {
  const a = (activity.devices || {})[t.serial] || { orders: [], logErrors: [] };
  const orders = a.orders || [];
  const errs = a.logErrors || [];
  const chipFor = (o) => {
    const c = el('li', 'chip' + (/work|run|active|claim|deliver/i.test(o.state) ? ' run' : ''), `${o.worker || 'order'}: ${o.summary || o.id}`);
    c.title = `${o.id} | ${o.state} | ${o.summary || ''}`;
    return c;
  };
  t.p.chips.replaceChildren(...orders.slice(0, 3).map(chipFor));
  if (orders.length > 3) t.p.chips.append(el('li', 'chip', `+${orders.length - 3} more`));
  t.p.chips.hidden = !orders.length;
  // compact overlay badges (used when the info sits under the screen)
  t.p.badges.replaceChildren();
  if (errs.length) {
    const e = el('span', 'badge bad', `${errs.length} err`);
    e.title = errs.slice(-5).map((x) => `${x.tag || ''} ${x.msg}`).join('\n');
    t.p.badges.append(e);
  }
  if (orders.length) {
    const o = el('span', 'badge run', orders.length === 1 ? `${orders[0].worker || 'order'}` : `${orders.length} orders`);
    o.title = orders.map((x) => `${x.worker}: ${x.summary}`).join('\n');
    t.p.badges.append(o);
  }
  t.p.errs.replaceChildren();
  if (errs.length) {
    t.p.errs.append(el('div', 'errcount', `${errs.length} log error${errs.length > 1 ? 's' : ''}`));
    errs.slice(-2).forEach((x) => { const r = el('div', 'errline', `${x.tag || x.level || 'E'}: ${x.msg}`); r.title = `${x.ts || ''} ${x.msg}`; t.p.errs.append(r); });
  }
  t.p.errs.hidden = !errs.length;
}

function renderWorkers() {
  const list = $('workers'); list.replaceChildren();
  const ws = activity.workers || [];
  const note = $('actNote');
  if (activity.source === 'none' || activity.source === 'error') {
    note.hidden = false;
    note.textContent = activity.source === 'error' ? `Activity unavailable: ${activity.error}` : 'Activity feed is not installed yet. Device tiles still work.';
  } else if (!ws.length) { note.hidden = false; note.textContent = 'No active workers right now.'; }
  else note.hidden = true;
  $('actAge').textContent = activity.generatedAt ? ago(activity.generatedAt) : '';
  ws.forEach((w) => {
    const li = el('li', 'worker');
    const top = el('div', 'worker-top');
    top.append(el('span', 'worker-name', w.label || w.session), el('span', 'worker-prov', w.provider || ''));
    const pill = el('span', 'pill' + (/work|run|active/i.test(w.state) ? ' work' : /idle|ready/i.test(w.state) ? ' on' : /fail|error|dead/i.test(w.state) ? ' bad' : ''), w.state || 'unknown');
    top.append(pill);
    li.append(top);
    if (w.orderSummary || w.orderId) li.append(el('p', 'worker-order', w.orderSummary || w.orderId));
    list.append(li);
  });
}

// ---- layout engine ----
// Every tile lives in a cell. The screen is the largest aspect-correct rectangle that fits the cell, either
// with the info line under it ("under") or with an info column beside it ("side"), whichever gives more screen.
function fit(t, cw, ch, mode) {
  const aw = mode === 'side' ? cw - SIDE_W - SIDE_GAP : cw;
  const ah = mode === 'side' ? ch : ch - UNDER_H;
  if (aw < 40 || ah < 40) return { w: 0, h: 0 };
  const w = Math.min(aw, ah * t.aspect);
  return { w, h: w / t.aspect };
}
function bestMode(t, cw, ch, compact) {
  if (compact) return 'under';
  const u = fit(t, cw, ch, 'under'), s = fit(t, cw, ch, 'side');
  return s.w * s.h > u.w * u.h * 1.0 ? 'side' : 'under';
}
function applyCell(t, x, y, cw, ch, compact = false) {
  const mode = bestMode(t, cw, ch, compact);
  const f = fit(t, cw, ch, mode);
  t.mode = mode;
  t.el.dataset.mode = mode;
  t.el.classList.toggle('compact', compact);
  const s = t.el.style;
  s.left = `${Math.round(x)}px`; s.top = `${Math.round(y)}px`; s.width = `${Math.round(cw)}px`; s.height = `${Math.round(ch)}px`;
  t.p.screen.style.width = `${Math.round(f.w)}px`; t.p.screen.style.height = `${Math.round(f.h)}px`;
  if (mode === 'side') t.p.side.append(t.p.actions); else t.p.screen.append(t.p.actions);
  t.p.info.style.width = mode === 'side' ? `${SIDE_W}px` : `${Math.round(Math.max(f.w, Math.min(cw, 220)))}px`;
  return f.w * f.h;
}

function gridPlan(list, availW, availH, cols) {
  const rows = Math.ceil(list.length / cols);
  const cw = (availW - (cols - 1) * GAP) / cols, ch = (availH - (rows - 1) * GAP) / rows;
  let score = 0;
  for (const t of list) { const m = bestMode(t, cw, ch, false); const f = fit(t, cw, ch, m); score += f.w * f.h; }
  return { cols, rows, cw, ch, score };
}

function layout() {
  if (ui.layout === 'runs') return;
  const list = devices.map((d) => tiles.get(d.serial)).filter(Boolean);
  const cs = getComputedStyle(stage);
  const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const narrow = window.innerWidth < 760;
  stage.classList.toggle('scroll', narrow);
  if (!list.length) return;

  if (narrow) {
    list.forEach((t) => {
      const ch = Math.min(window.innerHeight * 0.75, availW / t.aspect + UNDER_H);
      applyCell(t, 0, 0, availW, ch, false);
      t.el.style.left = t.el.style.top = '';
    });
    return;
  }
  const placeGrid = (items, p, x0 = 0, y0 = 0, w = availW) => {
    items.forEach((t, i) => {
      const r = Math.floor(i / p.cols), c = i % p.cols;
      const inRow = Math.min(p.cols, items.length - r * p.cols);
      const rowW = inRow * p.cw + (inRow - 1) * GAP;
      applyCell(t, x0 + (w - rowW) / 2 + c * (p.cw + GAP), y0 + r * (p.ch + GAP), p.cw, p.ch);
    });
  };
  if (ui.layout === 'focus' && list.length > 1) {
    const main = list.find((t) => t.serial === ui.focus) || list[0];
    ui.focus = main.serial;
    const strip = list.filter((t) => t !== main);
    if (availW / availH > 1.1) {
      const colW = STRIP_W, n = strip.length;
      const ch = (availH - (n - 1) * GAP) / n;
      applyCell(main, 0, 0, availW - colW - GAP, availH);
      strip.forEach((t, i) => applyCell(t, availW - colW, i * (ch + GAP), colW, ch, true));
    } else {
      const sh = 150, n = strip.length, cw = (availW - (n - 1) * GAP) / n;
      applyCell(main, 0, 0, availW, availH - sh - GAP);
      strip.forEach((t, i) => applyCell(t, i * (cw + GAP), availH - sh, cw, sh, true));
    }
  } else if (ui.layout === '2x2') {
    placeGrid(list, gridPlan(list, availW, availH, Math.min(2, list.length)));
  } else if (ui.layout === 'row') {
    placeGrid(list, gridPlan(list, availW, availH, list.length));
  } else {
    let best = null;
    for (let c = 1; c <= list.length; c++) { const p = gridPlan(list, availW, availH, c); if (!best || p.score > best.score) best = p; }
    placeGrid(list, best);
  }
  stage.style.overflow = 'hidden';
}

// ---- toolbar ----
function syncToolbar() {
  document.querySelectorAll('#layouts button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.layout === ui.layout)));
  const isRuns = ui.layout === 'runs';
  stage.hidden = isRuns;
  runsView.hidden = !isRuns;
  panel.hidden = !ui.panel;
  $('panelToggle').setAttribute('aria-expanded', String(ui.panel));
}
document.querySelectorAll('#layouts button').forEach((b) => b.addEventListener('click', () => {
  ui.layout = b.dataset.layout;
  persist();
  syncToolbar();
  if (ui.layout === 'runs') loadRunsList();
  else layout();
}));
$('panelToggle').addEventListener('click', () => { ui.panel = !ui.panel; persist(); syncToolbar(); layout(); });
window.addEventListener('resize', layout);

// ---- Runs view ----
function statusClass(status) {
  if (status === 'pass') return 'st-pass';
  if (status === 'fail') return 'st-fail';
  if (status === 'running') return 'st-running';
  return 'st-skip';
}
function statusLabel(status) {
  if (status === 'pass') return 'PASS';
  if (status === 'fail') return 'FAIL';
  if (status === 'skip') return 'SKIP';
  if (status === 'running') return 'RUNNING';
  return String(status || 'UNKNOWN').toUpperCase();
}
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function fmtDuration(startIso, endIso) {
  if (!startIso || !endIso) return '';
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
function shortPhoneName(d) {
  const known = devices.find((x) => x.serial === d.serial);
  if (known && known.label) return known.label;
  return d.model || d.serial;
}

const shotDialog = $('shotDialog');
function openShot(src, title) {
  $('shotTitle').textContent = title;
  $('shotImg').src = src;
  $('shotImg').alt = title;
  if (typeof shotDialog.showModal === 'function') shotDialog.showModal();
  else shotDialog.setAttribute('open', '');
}
$('shotClose').addEventListener('click', () => shotDialog.close());
shotDialog.addEventListener('click', (e) => { if (e.target === shotDialog) shotDialog.close(); });

function renderRunsList() {
  const list = $('runsList');
  list.replaceChildren();
  const btn = $('runSmokeBtn');
  btn.disabled = runsState.running;
  btn.textContent = runsState.running ? 'Running...' : 'Run smoke flow';

  if (!runsState.runs.length) {
    list.append(el('li', 'runs-empty', 'No runs recorded yet.'));
    return;
  }
  for (const r of runsState.runs) {
    const li = el('li');
    const item = el('button', 'run-item');
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(r.run_id === ui.runId));
    item.addEventListener('click', () => {
      ui.runId = r.run_id;
      persist();
      renderRunsList();
      loadRunDetail(r.run_id);
    });

    const top = el('div', 'run-item-top');
    top.append(
      el('span', 'run-item-flow', r.flow || r.run_id),
      el('span', statusClass(r.status), statusLabel(r.status)),
    );
    const time = el('div', 'run-item-time', `${fmtTime(r.started)}${r.started ? ` (${ago(r.started)})` : ''}`);
    const phones = el('div', 'run-item-phones');
    for (const d of (r.devices || [])) {
      const span = el('span', 'run-item-phone');
      span.append(
        `${shortPhoneName(d)} `,
        el('span', statusClass(d.status), statusLabel(d.status)),
        ` ${d.steps_passed ?? 0}/${d.steps_total ?? 0}`,
      );
      phones.append(span);
    }
    item.append(top, time, phones);
    li.append(item);
    list.append(li);
  }
}

function renderRunDetail(run) {
  const head = $('runHeader');
  const grid = $('runDevices');
  head.replaceChildren();
  grid.replaceChildren();

  if (!run) {
    head.append(el('h2', '', 'No run selected'));
    grid.append(el('div', 'runs-empty', 'Select a run on the left or start a smoke flow.'));
    return;
  }

  head.append(
    el('h2', '', run.flow || run.run_id),
    el('span', statusClass(run.status), statusLabel(run.status)),
    el('span', 'run-header-meta', fmtTime(run.started)),
  );
  const dur = fmtDuration(run.started, run.ended);
  if (dur) head.append(el('span', 'run-header-meta', dur));
  head.append(el('span', 'run-header-meta', `${(run.devices || []).length} device${(run.devices || []).length === 1 ? '' : 's'}`));

  if (!run.devices || !run.devices.length) {
    grid.append(el('div', 'runs-empty', 'No device results recorded for this run yet.'));
    return;
  }

  for (const d of run.devices) {
    const col = el('section', 'run-phone');
    const pHead = el('div', 'run-phone-head');
    const titleRow = el('div', 'run-phone-title');
    const h3 = el('h3');
    h3.append(d.model || d.serial, ' ', el('span', 'run-serial', d.serial));
    titleRow.append(h3, el('span', statusClass(d.status), statusLabel(d.status)));
    const meta = el('div', 'run-phone-meta');
    meta.append(el('span', '', `${d.steps_passed ?? 0}/${d.steps_total ?? 0} passed`));
    if (d.size) meta.append(el('span', '', d.size));
    if (d.logcat_errors > 0) {
      meta.append(el('span', 'st-fail', `${d.logcat_errors} logcat error${d.logcat_errors === 1 ? '' : 's'}`));
    }
    pHead.append(titleRow, meta);
    col.append(pHead);

    const steps = Array.isArray(d.steps) ? d.steps : [];
    const firstFail = steps.find((s) => s.status === 'fail');
    if (firstFail) {
      const banner = el('div', 'run-fail-banner');
      const idx = (typeof firstFail.i === 'number' ? firstFail.i : steps.indexOf(firstFail)) + 1;
      banner.append(
        el('div', 'run-fail-title', `First failure: step ${idx} (${firstFail.name})`),
        el('p', 'run-fail-err', firstFail.error || 'Step failed without error message'),
      );
      col.append(banner);
    }

    const wrap = el('div', 'run-steps-wrap');
    if (!steps.length) {
      wrap.append(el('div', 'runs-empty', 'Waiting for step results...'));
    } else {
      const table = el('table', 'run-steps');
      const thead = el('thead');
      const hr = el('tr');
      for (const label of ['#', 'Step', 'Status', 'Time', 'Shot']) hr.append(el('th', '', label));
      thead.append(hr);
      const tbody = el('tbody');
      steps.forEach((s, idx) => {
        const tr = el('tr', s.status === 'fail' ? 'is-fail' : '');
        const stepNum = (typeof s.i === 'number' ? s.i : idx) + 1;
        tr.append(el('td', 'run-step-idx', String(stepNum)));

        const nameTd = el('td');
        nameTd.append(el('span', 'run-step-name', s.name));
        if (s.action) nameTd.append(el('span', 'run-step-action', s.action));
        if (s.error) nameTd.append(el('span', 'run-step-err', s.error));
        tr.append(nameTd);

        tr.append(el('td', statusClass(s.status), statusLabel(s.status)));
        tr.append(el('td', 'run-step-ms', s.ms != null ? `${s.ms} ms` : '—'));

        const shotTd = el('td', 'run-step-shot');
        if (s.shot) {
          const src = `/runs/${encodeURIComponent(run.run_id)}/${encodeURIComponent(d.serial)}/${encodeURIComponent(s.shot)}`;
          const btn = el('button', 'shot-thumb-btn');
          btn.type = 'button';
          btn.title = `Open full screenshot: ${s.name}`;
          const img = el('img');
          img.src = src;
          img.alt = `${d.model || d.serial} step ${stepNum}: ${s.name}`;
          img.loading = 'lazy';
          btn.append(img);
          btn.addEventListener('click', () => openShot(src, `${d.model || d.serial} (${d.serial}) — step ${stepNum}: ${s.name}`));
          shotTd.append(btn);
        } else {
          shotTd.append(el('span', 'muted', '—'));
        }
        tr.append(shotTd);
        tbody.append(tr);
      });
      table.append(thead, tbody);
      wrap.append(table);
    }
    col.append(wrap);
    grid.append(col);
  }
}

function scheduleRunPoll() {
  clearTimeout(runPollTimer);
  const needsPoll = runsState.running || (runsState.selected && runsState.selected.status === 'running');
  if (!needsPoll || ui.layout !== 'runs') return;
  runPollTimer = setTimeout(async () => {
    if (document.hidden || ui.layout !== 'runs') { scheduleRunPoll(); return; }
    await loadRunsList({ keepDetail: true });
    if (ui.runId) await loadRunDetail(ui.runId);
    scheduleRunPoll();
  }, RUN_POLL_MS);
}

async function loadRunDetail(runId) {
  if (!runId) { runsState.selected = null; renderRunDetail(null); return; }
  try {
    const r = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    runsState.selected = await r.json();
    renderRunDetail(runsState.selected);
    scheduleRunPoll();
  } catch (err) {
    runsState.selected = null;
    $('runHeader').replaceChildren(el('h2', '', 'Unable to load run'));
    $('runDevices').replaceChildren(el('div', 'runs-empty', err.message));
  }
}

async function loadRunsList({ keepDetail = false } = {}) {
  try {
    const r = await fetch('/api/runs', { cache: 'no-store' });
    const j = await r.json();
    runsState.runs = j.runs || [];
    runsState.running = Boolean(j.running);
    runsState.active = j.active || null;
    if (!ui.runId || !runsState.runs.some((x) => x.run_id === ui.runId)) {
      ui.runId = runsState.runs[0] ? runsState.runs[0].run_id : null;
    }
    renderRunsList();
    if (!keepDetail) await loadRunDetail(ui.runId);
    scheduleRunPoll();
  } catch (err) {
    $('runsList').replaceChildren(el('li', 'runs-empty', `Failed to load runs: ${err.message}`));
  }
}

$('runSmokeBtn').addEventListener('click', async () => {
  const note = $('runStartStatus');
  const btn = $('runSmokeBtn');
  btn.disabled = true;
  note.hidden = false;
  note.className = 'runs-status-note';
  note.textContent = 'Starting us-signed-in-smoke...';
  try {
    const r = await fetch('/api/runs/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: 'us-signed-in-smoke' }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    runsState.running = true;
    note.textContent = `Running ${j.flow} across all devices...`;
    toast(`Started ${j.flow}`);
    await loadRunsList();
    scheduleRunPoll();
  } catch (err) {
    note.className = 'runs-status-note bad';
    note.textContent = err.message;
    toast(`Start run failed: ${err.message}`, true);
    btn.disabled = runsState.running;
  }
});

// ---- polling ----
function showEmpty(adb) {
  let e = stage.querySelector('.empty');
  if (!e) { e = el('div', 'empty'); stage.append(e); }
  e.replaceChildren();
  const box = el('div');
  box.append(el('h2', '', adb && !adb.ok ? 'adb is not reachable' : 'No devices connected'));
  box.append(el('p', '', adb && !adb.ok ? adb.error : 'Plug in a phone with USB debugging on, or start an emulator. This page picks them up within a few seconds.'));
  box.append(el('p', '', 'Check from a terminal with: adb devices -l'));
  e.append(box);
}
function hideEmpty() { const e = stage.querySelector('.empty'); if (e) e.remove(); }

async function pollDevices() {
  try {
    const r = await fetch('/api/devices', { cache: 'no-store' });
    const j = await r.json();
    devices = j.devices || [];
    const live = new Set(devices.map((d) => d.serial));
    for (const d of devices) {
      let t = tiles.get(d.serial);
      if (!t) { t = makeTile(d.serial); tiles.set(d.serial, t); }
      renderDevice(t, d);
    }
    for (const [serial, t] of tiles) if (!live.has(serial)) { t.alive = false; t.el.remove(); tiles.delete(serial); }
    const on = devices.filter((d) => d.online).length;
    $('summary').textContent = devices.length ? `${on} of ${devices.length} online` : (j.adb && !j.adb.ok ? 'adb unreachable' : 'No devices');
    if (devices.length) hideEmpty(); else showEmpty(j.adb);
    layout();
  } catch (err) {
    $('summary').textContent = `Server unreachable: ${err.message}`;
  }
}
async function pollActivity() {
  try {
    const r = await fetch('/api/activity', { cache: 'no-store' });
    activity = await r.json();
    for (const t of tiles.values()) renderActivityOnTile(t);
    renderWorkers();
    layout();
  } catch { /* keep last */ }
}

syncToolbar();
pollDevices(); pollActivity();
if (ui.layout === 'runs') loadRunsList();
setInterval(() => { if (!document.hidden) { pollDevices(); pollActivity(); } }, POLL_MS);
