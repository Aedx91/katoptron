// Katoptron Device Wall client. No dependencies.
const $ = (id) => document.getElementById(id);
const stage = $('stage'), panel = $('panel'), toastEl = $('toast');
const MIN_TILE_W = 236, MIN_COMPACT_W = 110, GAP = 12, STRIP_H = 84, COMPACT_CHROME = 26;
const POLL_MS = 3000;

// ---- persisted UI state ----
const store = {
  load() { try { return JSON.parse(localStorage.getItem('katoptron.wall') || '{}') || {}; } catch { return {}; } },
  save(s) { try { localStorage.setItem('katoptron.wall', JSON.stringify(s)); } catch { /* storage blocked */ } },
};
const ui = { layout: 'grid', panel: true, focus: null, ...store.load() };
const persist = () => store.save({ layout: ui.layout, panel: ui.panel, focus: ui.focus });

// ---- state ----
let devices = [];
let activity = { workers: [], devices: {} };
const tiles = new Map(); // serial -> { el, parts, aspect, loop, frames: [], lastId, hasFrame }
let chromeH = 150;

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
function makeTile(serial) {
  const root = el('article', 'tile');
  root.dataset.serial = serial;
  const head = el('div', 'tile-head');
  const dot = el('span', 'dot');
  const name = el('h3');
  const state = el('span', 'state');
  const fps = el('span', 'fps', '');
  head.append(dot, name, state, fps);
  const screen = el('div', 'screen');
  const img = el('img'); img.alt = ''; img.hidden = true;
  const ph = el('div', 'ph', 'Waiting for first frame');
  const tag = el('span', 'tag'); tag.hidden = true;
  screen.append(img, ph, tag);
  const facts = el('div', 'facts');
  const fModel = el('div'), fScreen = el('div'), fFg = el('div'), fBat = fScreen;
  facts.append(fModel, fScreen, fFg);
  const chips = el('ul', 'chips');
  const errs = el('p', 'errs');
  const actions = el('div', 'actions');
  const bScrcpy = el('button', 'btn', 'Open scrcpy'); bScrcpy.type = 'button';
  const bShot = el('button', 'btn', 'Screenshot'); bShot.type = 'button';
  const bFocus = el('button', 'btn', 'Focus'); bFocus.type = 'button';
  actions.append(bScrcpy, bShot, bFocus);
  root.append(head, screen, facts, chips, errs, actions);
  stage.append(root);

  const t = { serial, el: root, aspect: 0.5, frames: [], lastId: 0, hasFrame: false, alive: true,
    p: { dot, name, state, fps, screen, img, ph, tag, fModel, fScreen, fBat, fFg, chips, errs, bScrcpy, bShot, bFocus } };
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
  t.el.dataset.state = d.state;
  t.el.classList.toggle('dim', !online);
  p.name.textContent = d.label;
  p.name.title = `${d.label} (${d.serial})`;
  p.state.textContent = online ? '' : (d.state === 'unauthorized' ? 'Unauthorized' : d.state === 'offline' ? 'Offline' : d.state);
  if (d.screen && !t.hasFrame) t.aspect = d.screen.width / d.screen.height;
  const model = [d.manufacturer, d.model].filter(Boolean).join(' ') || 'Unknown model';
  p.fModel.replaceChildren(); p.fModel.append(model, ' ', el('b', '', d.serial));
  p.fScreen.textContent = [`Android ${d.android || '?'}`, d.screen ? `${d.screen.width}x${d.screen.height}` : null,
    d.battery ? `Battery ${d.battery.level}%${d.battery.charging ? ' charging' : ''}` : 'Battery unknown'].filter(Boolean).join('  |  ');
  p.fFg.textContent = shortPkg(d.foreground) ? `Foreground ${shortPkg(d.foreground)}` : 'Foreground unknown';
  p.fFg.title = d.foreground ? `${d.foreground.package}/${d.foreground.activity}` : '';
  p.tag.hidden = online;
  p.tag.textContent = online ? '' : (d.state === 'unauthorized' ? 'Unauthorized: accept the prompt on the device' : 'Offline: showing last frame');
  p.ph.textContent = online ? 'Waiting for first frame' : 'No frame captured yet';
  p.bScrcpy.disabled = p.bShot.disabled = !online;
}

function renderActivityOnTile(t) {
  const a = (activity.devices || {})[t.serial] || { orders: [], logErrors: [] };
  const orders = a.orders || [];
  t.p.chips.replaceChildren();
  orders.slice(0, 2).forEach((o) => {
    const c = el('li', 'chip' + (/work|run|active|claim/i.test(o.state) ? ' run' : ''), `${o.worker || 'order'}: ${o.summary || o.id}`);
    c.title = `${o.id} | ${o.state} | ${o.summary || ''}`;
    t.p.chips.append(c);
  });
  if (orders.length > 2) t.p.chips.append(el('li', 'chip', `+${orders.length - 2}`));
  t.p.chips.hidden = !orders.length;
  const errs = (a.logErrors || []).slice(-1)[0];
  t.p.errs.textContent = errs ? `${errs.tag || errs.level || 'E'}: ${errs.msg}` : '';
  t.p.errs.title = (a.logErrors || []).slice(-5).map((e) => `${e.ts || ''} ${e.tag || ''} ${e.msg}`).join('\n');
  t.p.errs.hidden = !errs;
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
function fitRows(list, availW, availH, maxCols, chrome) {
  const ok = (h) => {
    let rows = 1, used = 0, count = 0;
    for (const t of list) {
      const w = Math.max(h * t.aspect, MIN_TILE_W);
      if (w > availW) return false;
      if (count > 0 && (used + GAP + w > availW || count >= maxCols)) { rows++; used = 0; count = 0; }
      used += (count ? GAP : 0) + w; count++;
    }
    return rows * (h + chrome) + (rows - 1) * GAP <= availH;
  };
  let lo = 60, hi = Math.max(60, availH - chrome);
  if (!ok(lo)) return lo;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ok(mid)) lo = mid; else hi = mid; }
  return lo;
}

function place(list, h, availW, maxCols, chrome, top, centerBlock = true) {
  const rows = [];
  let cur = [], used = 0;
  for (const t of list) {
    const w = Math.max(h * t.aspect, MIN_TILE_W);
    if (cur.length && (used + GAP + w > availW || cur.length >= maxCols)) { rows.push(cur); cur = []; used = 0; }
    cur.push({ t, w }); used += (cur.length > 1 ? GAP : 0) + w;
  }
  if (cur.length) rows.push(cur);
  let y = top, maxY = top;
  for (const r of rows) {
    const rowW = r.reduce((s, c) => s + c.w, 0) + GAP * (r.length - 1);
    let x = centerBlock ? Math.max(0, (availW - rowW) / 2) : 0;
    for (const c of r) { setTile(c.t, x, y, c.w, h); x += c.w + GAP; }
    y += h + chrome + GAP; maxY = y - GAP;
  }
  return maxY;
}

function setTile(t, x, y, w, h) {
  const s = t.el.style;
  s.left = `${Math.round(x)}px`; s.top = `${Math.round(y)}px`; s.width = `${Math.round(w)}px`;
  t.p.screen.style.height = `${Math.round(h)}px`;
  t.p.screen.style.width = `${Math.round(Math.min(h * t.aspect, w))}px`;
}

function layout() {
  const list = devices.map((d) => tiles.get(d.serial)).filter(Boolean);
  const cs = getComputedStyle(stage);
  const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const narrow = window.innerWidth < 760;
  stage.classList.toggle('scroll', narrow);
  list.forEach((t) => t.el.classList.remove('compact'));
  if (!list.length) return;
  const measured = list.map((t) => t.el.offsetHeight - t.p.screen.offsetHeight).filter((n) => n > 0);
  if (measured.length) chromeH = Math.max(...measured);

  if (narrow) {
    list.forEach((t) => {
      const w = Math.min(availW, 360);
      const h = Math.min(w / t.aspect, window.innerHeight * 0.7);
      const s = t.el.style; s.left = s.top = ''; s.width = `${Math.max(w, Math.min(availW, MIN_TILE_W))}px`;
      t.p.screen.style.height = `${Math.round(h)}px`; t.p.screen.style.width = `${Math.round(Math.min(h * t.aspect, w))}px`;
    });
    return;
  }
  let bottom;
  if (ui.layout === 'focus' && list.length > 1) {
    const main = list.find((t) => t.serial === ui.focus) || list[0];
    ui.focus = main.serial;
    const strip = list.filter((t) => t !== main);
    strip.forEach((t) => t.el.classList.add('compact'));
    if (availW / availH > 1.1) {
      // wide: main on the left, thumbnails stacked in a column on the right
      const n = strip.length;
      const hs = Math.max(60, Math.min(240, (availH - (n - 1) * GAP) / n - COMPACT_CHROME));
      const colW = Math.max(...strip.map((t) => Math.max(hs * t.aspect, MIN_COMPACT_W)));
      const mainAreaW = availW - colW - GAP * 2;
      const h = Math.max(120, Math.min(availH - chromeH, mainAreaW / main.aspect));
      const w = Math.max(h * main.aspect, MIN_TILE_W);
      setTile(main, Math.max(0, (mainAreaW - w) / 2), 0, w, h);
      let y = 0;
      strip.forEach((t) => { setTile(t, availW - colW, y, colW, hs); y += hs + COMPACT_CHROME + GAP; });
      bottom = Math.max(y - GAP, h + chromeH);
    } else {
      const stripBlock = STRIP_H + COMPACT_CHROME + GAP;
      const h = Math.max(120, Math.min(availH - stripBlock - chromeH, availW / main.aspect));
      const w = Math.max(h * main.aspect, MIN_TILE_W);
      setTile(main, Math.max(0, (availW - w) / 2), 0, w, h);
      bottom = place(strip, STRIP_H, availW, 99, COMPACT_CHROME, h + chromeH + GAP);
    }
  } else {
    const maxCols = ui.layout === '2x2' ? 2 : ui.layout === 'row' ? 99 : 99;
    let h;
    if (ui.layout === 'row') {
      // one row: widest h whose tiles all fit on one line
      let lo = 60, hi = Math.max(60, availH - chromeH);
      const fits = (hh) => list.reduce((s, t) => s + Math.max(hh * t.aspect, MIN_TILE_W), 0) + GAP * (list.length - 1) <= availW;
      if (fits(hi)) lo = hi; else while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
      h = lo;
      bottom = place(list, h, availW, 99, chromeH, 0);
    } else {
      h = fitRows(list, availW, availH, maxCols, chromeH);
      bottom = place(list, h, availW, maxCols, chromeH, 0);
    }
  }
  stage.style.overflow = bottom > availH + 2 ? 'auto' : 'hidden';
}

// ---- toolbar ----
function syncToolbar() {
  document.querySelectorAll('#layouts button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.layout === ui.layout)));
  panel.hidden = !ui.panel;
  $('panelToggle').setAttribute('aria-expanded', String(ui.panel));
}
document.querySelectorAll('#layouts button').forEach((b) => b.addEventListener('click', () => { ui.layout = b.dataset.layout; persist(); syncToolbar(); layout(); }));
$('panelToggle').addEventListener('click', () => { ui.panel = !ui.panel; persist(); syncToolbar(); layout(); });
window.addEventListener('resize', layout);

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
setInterval(() => { if (!document.hidden) { pollDevices(); pollActivity(); } }, POLL_MS);
