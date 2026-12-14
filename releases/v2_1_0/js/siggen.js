// Signal Generator dialog: builds a layered signal with js/siggen-engine.js, previews it, and adds it as a channel.
// A generated channel keeps its settings in its "generator" property, so it can be reopened and regenerated later.
'use strict';
(function (F) {
  const $ = id => document.getElementById(id);
  const E = F.siggenEngine;
  const dlg = $('dlg-siggen');
  if (!dlg || !E) return;

  const LS_LAST = 'fuse.siggen.last';
  const LS_PRESETS = 'fuse.siggen.presets';
  const PREVIEW_DELAY = 120;
  const clone = o => JSON.parse(JSON.stringify(o));
  const fmt = (v, sig = 4) => {
    if (!Number.isFinite(v)) return v !== v ? '\u2013' : String(v);
    const a = Math.abs(v);
    return a !== 0 && (a >= 1e6 || a < 1e-4) ? v.toExponential(sig - 1) : String(+v.toPrecision(sig));
  };
  const numOrBlank = s => (s === '' || s == null ? '' : Number(s));

  let hooks = null;
  let cfg = null;              // the settings being edited
  let selLayer = 0;
  let selPoint = -1;
  let editing = null;          // the generated channel being edited, if any
  let result = null;           // { times, values, layer, stats, warnings, error }
  let view = null;             // preview time range [a, b] (s) or null for all
  let previewTimer = 0;

  // ------------------------------------------------------------------ channels
  function channelPath(ch) {
    const ds = ch.parent, col = ds && ds.parent;
    return [col && col.label, ds && ds.label, ch.labelStr].map(s => s || '');
  }
  // Position in the tree, to tell apart channels with the same names after reloading a file.
  function channelIndex(ch) {
    const ds = ch.parent, col = ds && ds.parent, m = col && col.parent;
    return [m && m.collections ? m.collections.indexOf(col) : -1, col ? col.datasets.indexOf(ds) : -1, ds ? ds.channelList.indexOf(ch) : -1];
  }
  // Channel ids are only unique within one page load, so a reference trusts its id only in the session that made it.
  const SESSION = Math.random().toString(36).slice(2);
  const channelRef = ch => (ch ? { id: ch.id, session: SESSION, path: channelPath(ch), index: channelIndex(ch) } : null);
  function numericChannels() {
    return hooks ? hooks.manager().channels().filter(c => !c.isString && c.parent && c.parent.sampleTimes.length) : [];
  }
  // By id within this session, otherwise (e.g. after reloading a .fus file) by its collection / data set / name.
  function resolveChannel(ref) {
    if (!ref) return null;
    const all = numericChannels();
    const byId = ref.session === SESSION && all.find(c => c.id === ref.id);
    if (byId) return byId;
    if (!Array.isArray(ref.path)) return null;
    const key = ref.path.join('\u0000');
    const named = all.filter(c => channelPath(c).join('\u0000') === key);
    const idx = Array.isArray(ref.index) ? ref.index.join(',') : null;
    return named.find(c => channelIndex(c).join(',') === idx) || named[0] || null;
  }
  function channelOptions(select, ref, noneText) {
    select.textContent = '';
    if (noneText) select.add(new Option(noneText, ''));
    const cur = resolveChannel(ref);
    for (const c of numericChannels()) {
      const path = channelPath(c);
      const o = new Option(`${path[2] || '(unnamed)'}${c.units ? ` (${c.units})` : ''} \u2013 ${path.slice(0, 2).filter(Boolean).join(' \u203a ')}`, String(c.id));
      select.add(o);
    }
    if (ref && !cur) select.add(new Option(`(missing) ${ref.path ? ref.path[2] : ''}`, 'missing'));
    select.value = cur ? String(cur.id) : ref ? 'missing' : '';
  }

  // ------------------------------------------------------------------ presets
  function layer(type, params = {}, extra = {}) {
    const L = E.defaultLayer(type);
    Object.assign(L.params, params);
    return Object.assign(L, extra);
  }
  const envOf = (presetId, extra = {}) => {
    const p = E.ENV_PRESETS.find(q => q.id === presetId);
    return { enabled: true, interp: p.interp || 'linear', repeat: '', points: p.points.map(([x, y]) => ({ x, y })), ...extra };
  };
  const BUILTIN = [
    { id: 'sine', name: 'Sine 10 Hz', build: c => { c.name = 'Sine'; } },
    { id: 'noisy', name: 'Noisy sine', build: c => { c.name = 'Noisy sine'; c.layers = [layer('sine', { freq: 5 }), layer('white', { amp: 0.2 })]; } },
    { id: 'square', name: 'Square 5 Hz, 25 % duty', build: c => { c.name = 'Square'; c.layers = [layer('square', { freq: 5, duty: 25 })]; } },
    { id: 'chirp', name: 'Chirp 1 \u2013 200 Hz (log)', build: c => { c.name = 'Chirp'; c.timing.rate = 2000; c.layers = [layer('chirp', { f0: 1, f1: 200, law: 'log' })]; } },
    { id: 'am', name: 'AM tone', build: c => { c.name = 'AM'; c.layers = [layer('am', { freq: 50, fm: 1, depth: 80 })]; } },
    { id: 'adsr', name: 'Tone bursts with ADSR envelope', build: c => {
      c.name = 'Tone bursts'; c.timing.duration = 4;
      const L = layer('sine', { freq: 40 });
      L.envelope = { enabled: true, interp: 'exponential', repeat: 1, points: E.adsrPoints(0.05, 0.15, 0.6, 0.3, 1) };
      c.layers = [L];
    } },
    { id: 'ring', name: 'Damped ringing (impacts)', build: c => {
      c.name = 'Impact response'; c.units = 'g'; c.timing.rate = 5000; c.timing.duration = 2;
      c.layers = [layer('damped', { delay: 0.2, freq: 120, amp: 5, tau: 0.05 }), layer('damped', { delay: 1.1, freq: 120, amp: 3, tau: 0.05 }), layer('white', { amp: 0.05 })];
    } },
    { id: 'stepnoise', name: 'Step response with noise', build: c => {
      c.name = 'Step response'; c.timing.duration = 5;
      c.layers = [layer('step', { delay: 1, rise: 0.4, edge: 'exponential', amp: 10 }), layer('colored', { amp: 0.3, color: 'pink' })];
    } },
    { id: 'thrust', name: 'Synthetic motor thrust', build: c => {
      c.name = 'Thrust'; c.units = 'N'; c.timing.duration = 3; c.timing.rate = 500;
      const L = layer('constant', { value: 150 }, { start: 0.5, end: 2.5 });
      L.envelope = envOf('thrust');
      c.layers = [L, layer('bandnoise', { amp: 4, band: 'lowpass', f1: 60 }, { start: 0.5, end: 2.5, op: 'add' })];
    } },
    { id: 'drift', name: 'Sensor drift, noise and glitches', build: c => {
      c.name = 'Sensor'; c.timing.duration = 30; c.timing.rate = 100;
      c.layers = [layer('constant', { value: 20 }), layer('wander', { rate: 0.1, amp: 1.5 }), layer('white', { amp: 0.1 }), layer('spikes', { rate: 0.2, amp: 4 })];
    } },
    { id: 'addnoise', name: 'Add noise to the selected channel', needsChannel: true, build: (c, ch) => {
      c.name = `${ch.labelStr || 'Channel'} + noise`; c.units = ch.units;
      c.timing.source = 'channel'; c.timing.channel = channelRef(ch);
      const s = numericStats(ch);
      c.layers = [layer('channel', { channel: channelRef(ch) }), layer('white', { amp: +(s.std * 0.1 || 0.1).toPrecision(2) })];
    } },
    { id: 'modulate', name: 'Fade the selected channel in and out', needsChannel: true, build: (c, ch) => {
      c.name = `${ch.labelStr || 'Channel'} (faded)`; c.units = ch.units;
      c.timing.source = 'channel'; c.timing.channel = channelRef(ch);
      const L = layer('channel', { channel: channelRef(ch) });
      L.envelope = envOf('fadeinout');
      c.layers = [L];
    } }
  ];
  function numericStats(ch) { return E.stats(ch.data); }

  function loadUserPresets() {
    try { const o = JSON.parse(localStorage.getItem(LS_PRESETS) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  }
  function saveUserPresets(o) { try { localStorage.setItem(LS_PRESETS, JSON.stringify(o)); } catch (e) { /* storage full or blocked */ } }

  function fillPresetList() {
    const s = $('sg-preset');
    s.textContent = '';
    s.add(new Option('Choose…', ''));
    const g1 = document.createElement('optgroup');
    g1.label = 'Examples';
    for (const b of BUILTIN) g1.appendChild(new Option(b.name, `b:${b.id}`));
    s.add(g1);
    const user = loadUserPresets(), names = Object.keys(user).sort((a, b) => a.localeCompare(b));
    if (names.length) {
      const g2 = document.createElement('optgroup');
      g2.label = 'My presets';
      for (const n of names) g2.appendChild(new Option(n, `u:${n}`));
      s.add(g2);
    }
    s.value = '';
    $('sg-preset-delete').disabled = true;
  }

  function applyPreset(value) {
    if (!value) return;
    let next;
    if (value.startsWith('b:')) {
      const b = BUILTIN.find(q => q.id === value.slice(2));
      let ch = null;
      if (b.needsChannel) {
        ch = hooks.selectedChannel();
        if (!ch || ch.isString) ch = numericChannels()[0];
        if (!ch) { alert('Load some data first: this example works on a loaded channel.'); fillPresetList(); return; }
      }
      next = E.defaultConfig();
      next.color = cfg.color;
      b.build(next, ch);
    } else {
      const u = loadUserPresets()[value.slice(2)];
      if (!u) return;
      next = normalise(clone(u));
      next.color = next.color || cfg.color;
    }
    cfg = next;
    selLayer = 0; selPoint = -1; view = null;
    renderAll();
    $('sg-preset').value = value;
    $('sg-preset-delete').disabled = !value.startsWith('u:');
  }

  // Fills in anything missing from settings saved by an older version or typed by hand.
  function normalise(c) {
    const d = E.defaultConfig();
    if (!c || typeof c !== 'object') return d;
    c.timing = Object.assign(d.timing, c.timing || {});
    c.output = Object.assign(d.output, c.output || {});
    c.layers = (Array.isArray(c.layers) ? c.layers : []).filter(L => L && E.TYPE_MAP[L.type]).map(L => {
      const base = E.defaultLayer(L.type);
      const out = Object.assign(base, L);
      out.params = Object.assign(E.defaultLayer(L.type).params, L.params || {});
      out.envelope = Object.assign(E.defaultEnvelope(), L.envelope || {});
      if (!Array.isArray(out.envelope.points) || !out.envelope.points.length) out.envelope.points = E.defaultEnvelope().points;
      if (!E.OPS.some(o => o.id === out.op)) out.op = 'add';
      return out;
    });
    for (const k of ['name', 'units', 'color']) if (typeof c[k] !== 'string') c[k] = d[k];
    return c;
  }

  // ------------------------------------------------------------------ form <-> settings
  const outFields = { normalize: 'sg-normalize', gain: 'sg-gain', offset: 'sg-offset', quantize: 'sg-quantize', clipMin: 'sg-clipmin', clipMax: 'sg-clipmax' };

  function renderAll() {
    $('sg-name').value = cfg.name;
    $('sg-units').value = cfg.units;
    $('sg-colour').value = /^#[0-9a-f]{6}$/i.test(cfg.color) ? cfg.color : '#0000ff';
    renderTiming();
    for (const [k, id] of Object.entries(outFields)) $(id).value = cfg.output[k] === '' || cfg.output[k] == null ? '' : cfg.output[k];
    renderLayers();
    renderLayerEditor();
    schedulePreview(true);
  }

  function renderTiming() {
    const tm = cfg.timing, tb = $('sg-timebase');
    channelOptions(tb, tm.source === 'channel' ? tm.channel : null, 'New timeline (sample rate and duration below)');
    if (tm.source !== 'channel') tb.value = '';
    const custom = tm.source !== 'channel';
    $('sg-rate').value = tm.rate; $('sg-duration').value = tm.duration; $('sg-start').value = tm.start;
    for (const id of ['sg-rate', 'sg-duration', 'sg-start', 'sg-use-view', 'sg-use-bars']) $(id).disabled = !custom;
    const r = hooks.ranges();
    $('sg-use-bars').disabled = !custom || !r.bars;
    updateTimingInfo();
  }

  function updateTimingInfo() {
    const tm = cfg.timing, info = $('sg-timing-info');
    if (tm.source === 'channel') {
      const ch = resolveChannel(tm.channel);
      if (!ch) { info.textContent = 'The channel is not loaded.'; return; }
      const t = ch.parent.sampleTimes, n = t.length;
      const span = n > 1 ? (ch.parent.getMaxTime() - t[0]) / 1000 : 0;
      info.textContent = `${n.toLocaleString()} samples, ${fmt(n > 1 && span > 0 ? (n - 1) / span : 0)} Hz average, ` +
        `${fmt((t[0] + ch.timeShift) / 1000)} to ${fmt((ch.parent.getMaxTime() + ch.timeShift) / 1000)} s. The new channel is added to the same data set.`;
    } else {
      const n = Math.round(tm.duration * tm.rate) + 1;
      info.textContent = tm.rate > 0 && tm.duration > 0
        ? `${Number.isFinite(n) ? n.toLocaleString() : '?'} samples, Nyquist ${fmt(tm.rate / 2)} Hz. The new channel is put in a "Signal Generator" collection.`
        : 'Enter a sample rate and a duration above 0.';
    }
  }

  function readTop() {
    cfg.name = $('sg-name').value;
    cfg.units = $('sg-units').value;
    cfg.color = $('sg-colour').value;
    for (const [k, id] of Object.entries(outFields)) cfg.output[k] = numOrBlank($(id).value);
    cfg.timing.rate = Number($('sg-rate').value);
    cfg.timing.duration = Number($('sg-duration').value);
    cfg.timing.start = Number($('sg-start').value) || 0;
    updateTimingInfo();
    schedulePreview(true);
  }

  // ------------------------------------------------------------------ layer list
  const opSymbol = id => (E.OPS.find(o => o.id === id) || E.OPS[0]).symbol;

  function renderLayers() {
    const list = $('sg-layers');
    list.textContent = '';
    if (!cfg.layers.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No layers: add one below.';
      list.appendChild(li);
    }
    cfg.layers.forEach((L, i) => {
      const li = document.createElement('li');
      li.classList.toggle('selected', i === selLayer);
      li.classList.toggle('disabled', !L.enabled);
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = L.enabled;
      cb.title = 'Use this layer';
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => { L.enabled = cb.checked; li.classList.toggle('disabled', !L.enabled); schedulePreview(true); });
      const op = document.createElement('span');
      op.className = 'op';
      op.textContent = i === 0 && L.op === 'add' ? '' : opSymbol(L.op);
      op.title = (E.OPS.find(o => o.id === L.op) || E.OPS[0]).name;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = E.layerSummary(L);
      name.title = name.textContent;
      li.append(cb, op, name);
      if (L.envelope && L.envelope.enabled) {
        const env = document.createElement('span');
        env.className = 'env';
        env.textContent = '\u2312';
        env.title = 'Has an amplitude envelope';
        li.appendChild(env);
      }
      if (L.start !== '' || L.end !== '') {
        const win = document.createElement('span');
        win.className = 'win';
        win.textContent = `${L.start === '' ? '' : fmt(+L.start)}\u2013${L.end === '' ? '' : fmt(+L.end)} s`;
        win.title = 'Active time window';
        li.appendChild(win);
      }
      li.addEventListener('click', () => { if (selLayer !== i) { selLayer = i; selPoint = -1; renderLayers(); renderLayerEditor(); schedulePreview(false); } });
      list.appendChild(li);
    });
    $('sg-dup').disabled = $('sg-remove').disabled = !cfg.layers.length;
    $('sg-up').disabled = selLayer <= 0;
    $('sg-down').disabled = selLayer >= cfg.layers.length - 1;
  }

  function updateLayerRow() {
    const li = $('sg-layers').children[selLayer], L = cfg.layers[selLayer];
    if (!li || !L) return;
    renderLayers();
  }

  // ------------------------------------------------------------------ layer editor
  function renderLayerEditor() {
    const L = cfg.layers[selLayer];
    const ed = $('sg-layer-editor'), env = $('sg-envelope');
    ed.disabled = env.disabled = !L;
    $('sg-params').textContent = '';
    if (!L) {
      $('sg-layer-legend').textContent = 'Layer';
      $('sg-type-desc').textContent = '';
      drawEnvelope();
      return;
    }
    $('sg-layer-legend').textContent = `Layer ${selLayer + 1}`;
    $('sg-type').value = L.type;
    $('sg-op').value = L.op;
    $('sg-lstart').value = L.start;
    $('sg-lend').value = L.end;
    const T = E.TYPE_MAP[L.type];
    $('sg-type-desc').textContent = T.desc;
    const box = $('sg-params');
    for (const ps of T.params) box.appendChild(paramField(L, ps));
    renderEnvelopeControls();
  }

  function paramField(L, ps) {
    const label = document.createElement('label');
    const changed = () => { updateLayerRow(); schedulePreview(true); };
    if (ps.kind === 'check') {
      label.className = 'check wide';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = E.param(L, ps.key);
      cb.addEventListener('change', () => { L.params[ps.key] = cb.checked; changed(); });
      label.append(cb, ` ${ps.label}`);
      return label;
    }
    label.append(ps.label);
    if (ps.kind === 'select') {
      const s = document.createElement('select');
      for (const [v, t] of ps.options) s.add(new Option(t, v));
      s.value = E.param(L, ps.key);
      s.addEventListener('change', () => { L.params[ps.key] = s.value; changed(); });
      label.appendChild(s);
    } else if (ps.kind === 'channel') {
      label.className = 'wide';
      const s = document.createElement('select');
      channelOptions(s, L.params.channel, 'Choose a channel…');
      s.addEventListener('change', () => {
        const ch = numericChannels().find(c => String(c.id) === s.value);
        L.params.channel = channelRef(ch);
        if (ch && !cfg.units) { cfg.units = ch.units; $('sg-units').value = ch.units; }
        changed();
      });
      label.appendChild(s);
    } else if (ps.kind === 'text') {
      label.className = 'wide';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.spellcheck = false;
      inp.className = 'expr';
      inp.value = L.params[ps.key] == null ? '' : L.params[ps.key];
      inp.addEventListener('input', () => { L.params[ps.key] = inp.value; changed(); });
      label.appendChild(inp);
    } else {
      const row = document.createElement('span');
      row.className = 'sg-num-row';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.step = ps.step || 'any';
      if (ps.min != null) inp.min = ps.min;
      if (ps.max != null) inp.max = ps.max;
      if (ps.placeholder) inp.placeholder = ps.placeholder;
      const v = L.params[ps.key];
      inp.value = v === '' || v == null ? '' : v;
      inp.addEventListener('input', () => { L.params[ps.key] = numOrBlank(inp.value); changed(); });
      row.appendChild(inp);
      if (ps.kind === 'seed') {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = '\u{1F3B2}';
        b.title = 'New random seed (the same seed always gives the same noise)';
        b.setAttribute('aria-label', 'New random seed');
        b.addEventListener('click', () => { inp.value = L.params[ps.key] = E.randomSeed(); changed(); });
        row.appendChild(b);
      }
      label.appendChild(row);
    }
    return label;
  }

  // ------------------------------------------------------------------ generation + preview
  function timelineMs() {
    const tm = cfg.timing;
    if (tm.source === 'channel') {
      const ch = resolveChannel(tm.channel);
      if (!ch) throw new Error('The channel whose sample times are used is not loaded.');
      const ds = ch.parent;
      if (!ds.monotonic) throw new Error('The sample times of that channel\u2019s data set are not in increasing order.');
      const t = ds.sampleTimes, out = new Float64Array(t.length);
      for (let i = 0; i < t.length; i++) out[i] = t[i] + ch.timeShift;
      return { times: out, ref: ch };
    }
    return { times: E.customTimes(tm), ref: null };
  }

  function runGenerate(captureLayer) {
    const { times, ref } = timelineMs();
    const r = E.generate(cfg, times, { captureLayer, resolveChannel });
    return { times, ref, values: r.values, layer: r.layer, warnings: r.warnings, fs: r.fs, t0: r.t0, t1: r.t1 };
  }

  function schedulePreview(full) {
    clearTimeout(previewTimer);
    if (!full && result && !result.error) { drawPreview(); drawEnvelope(); }
    previewTimer = setTimeout(computePreview, full ? PREVIEW_DELAY : 0);
  }

  function computePreview() {
    previewTimer = 0;
    if (!dlg.open) return;
    try {
      const r = runGenerate($('sg-show-layer').checked && cfg.layers.length ? selLayer : -1);
      r.stats = E.stats(r.values);
      result = r;
      if (view && (view[1] <= r.t0 || view[0] >= r.t1)) view = null;
    } catch (e) {
      result = { error: e.message || String(e) };
    }
    updateResultText();
    drawPreview();
    drawEnvelope();
  }

  function updateResultText() {
    const r = result, u = cfg.units ? ` ${cfg.units}` : '';
    $('sg-error').textContent = r && r.error ? r.error : '';
    $('sg-warn').textContent = r && r.warnings ? r.warnings.join(' ') : '';
    const ok = r && !r.error;
    $('sg-create').disabled = $('sg-csv').disabled = !ok || !r.stats.count;
    $('sg-update').disabled = !ok || !r.stats.count;
    if (!ok) { $('sg-stats').textContent = ''; return; }
    const s = r.stats;
    $('sg-stats').textContent = `${r.values.length.toLocaleString()} samples \u00b7 ${fmt(r.fs)} Hz \u00b7 ${fmt(r.t1 - r.t0)} s \u00b7 ` +
      `min ${fmt(s.min)}${u} \u00b7 max ${fmt(s.max)}${u} \u00b7 mean ${fmt(s.mean)}${u} \u00b7 RMS ${fmt(s.rms)}${u} \u00b7 ` +
      `std dev ${fmt(s.std)}${u} \u00b7 peak-to-peak ${fmt(s.pp)}${u}` + (Number.isFinite(s.crest) ? ` \u00b7 crest factor ${fmt(s.crest, 3)}` : '') +
      (s.gaps ? ` \u00b7 ${s.gaps.toLocaleString()} gap samples` : '');
  }

  function setupCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(50, canvas.clientWidth), H = Math.max(50, canvas.clientHeight);
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '11px Arial, Helvetica, sans-serif';
    return { ctx, W, H };
  }

  function drawYAxis(ctx, lo, hi, x0, x1, y0, y1, fmtLabel = v => fmt(+v.toPrecision(10))) {
    const step = F.niceStep((hi - lo) / Math.max(2, (y1 - y0) / 30));
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) {
      const y = Math.round(y1 - (v - lo) / (hi - lo) * (y1 - y0)) + 0.5;
      ctx.strokeStyle = Math.abs(v) < step * 1e-6 ? '#bbb' : '#ececec';
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      ctx.fillStyle = '#555';
      ctx.fillText(fmtLabel(Math.abs(v) < step * 1e-6 ? 0 : v), x0 - 4, y);
    }
  }
  function drawXAxis(ctx, a, b, x0, x1, y0, y1, label) {
    const step = F.niceStep((b - a) / Math.max(2, (x1 - x0) / 80));
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (let v = Math.ceil(a / step) * step; v <= b + step * 1e-6; v += step) {
      const x = Math.round(x0 + (v - a) / (b - a) * (x1 - x0)) + 0.5;
      ctx.strokeStyle = '#ececec';
      ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
      ctx.fillStyle = '#555';
      ctx.fillText(fmt(+v.toPrecision(10)), x, y1 + 3);
    }
    if (label) { ctx.textAlign = 'right'; ctx.fillText(label, x1, y1 + 15); }
  }

  // Min/max per pixel column, so any number of samples draws in O(width) segments.
  function drawTrace(ctx, times, vals, a, b, toX, toY, x0, x1) {
    const n = times.length;
    let lo = F.lowerBound(times, a * 1000);
    if (lo > 0) lo--;
    let hi = F.lowerBound(times, b * 1000);
    if (hi < n) hi++;
    ctx.beginPath();
    let col = NaN, cmin = 0, cmax = 0, first = 0, last = 0, pen = false;
    const flush = () => {
      if (col !== col) return;
      if (!pen) { ctx.moveTo(col, toY(first)); pen = true; } else ctx.lineTo(col, toY(first));
      if (cmin !== cmax) { ctx.lineTo(col, toY(cmin)); ctx.lineTo(col, toY(cmax)); }
      ctx.lineTo(col, toY(last));
    };
    for (let i = lo; i < hi; i++) {
      const v = vals[i];
      if (v !== v) { flush(); col = NaN; pen = false; continue; }
      const x = Math.round(toX(times[i] / 1000));
      if (x !== col) { flush(); col = x; cmin = cmax = first = last = v; }
      else { if (v < cmin) cmin = v; if (v > cmax) cmax = v; last = v; }
    }
    flush();
    ctx.stroke();
  }

  const PV = { left: 58, right: 10, top: 8, bottom: 30 };
  function previewLayout() {
    const canvas = $('sg-canvas'), { ctx, W, H } = setupCanvas(canvas);
    const r = result;
    const x0 = PV.left, x1 = W - PV.right, y0 = PV.top, y1 = H - PV.bottom;
    const [a, b] = view || [r.t0, r.t1 > r.t0 ? r.t1 : r.t0 + 1];
    return { ctx, W, H, x0, x1, y0, y1, a, b, toX: t => x0 + (t - a) / (b - a) * (x1 - x0), fromX: x => a + (x - x0) / (x1 - x0) * (b - a) };
  }

  function drawPreview() {
    const canvas = $('sg-canvas');
    if (!result || result.error || !result.values) {
      const { ctx, W, H } = setupCanvas(canvas);
      ctx.fillStyle = '#fafafa'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#888'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(result && result.error ? 'Nothing to show: see the message below' : 'Preview', W / 2, H / 2);
      return;
    }
    const L = previewLayout(), { ctx, W, H, x0, x1, y0, y1, a, b, toX } = L;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    // Vertical range over the visible part, including the captured layer.
    const r = result, times = r.times;
    let mn = Infinity, mx = -Infinity;
    const i0 = Math.max(0, F.lowerBound(times, a * 1000) - 1), i1 = Math.min(times.length, F.lowerBound(times, b * 1000) + 1);
    const scan = arr => { for (let i = i0; i < i1; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; } };
    scan(r.values);
    if (r.layer) scan(r.layer);
    if (!(mn <= mx)) { mn = -1; mx = 1; }
    if (mn === mx) { mn -= Math.abs(mn) * 0.1 || 1; mx += Math.abs(mx) * 0.1 || 1; }
    const pad = (mx - mn) * 0.06; mn -= pad; mx += pad;
    const toY = v => y1 - (v - mn) / (mx - mn) * (y1 - y0);
    L.mn = mn; L.mx = mx; L.toY = toY;
    ctx.lineWidth = 1;
    drawYAxis(ctx, mn, mx, x0, x1, y0, y1);
    drawXAxis(ctx, a, b, x0, x1, y0, y1, 'Time (s)');
    ctx.strokeStyle = '#aaa';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    if (r.layer) {
      ctx.strokeStyle = 'rgba(120,120,120,0.55)';
      drawTrace(ctx, times, r.layer, a, b, toX, toY, x0, x1);
    }
    ctx.strokeStyle = $('sg-colour').value;
    ctx.lineWidth = 1.25;
    drawTrace(ctx, times, r.values, a, b, toX, toY, x0, x1);
    if (hoverX != null && hoverX >= x0 && hoverX <= x1) {
      const t = L.fromX(hoverX), i = F.nearestIndex(times, t * 1000);
      const v = r.values[i], x = toX(times[i] / 1000);
      ctx.strokeStyle = '#888'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
      if (v === v) { ctx.fillStyle = '#000'; ctx.beginPath(); ctx.arc(x, toY(v), 3, 0, 2 * Math.PI); ctx.fill(); }
      $('sg-readout').textContent = `t = ${fmt(times[i] / 1000, 6)} s \u00b7 ${fmt(v, 6)}${cfg.units ? ' ' + cfg.units : ''}` +
        (r.layer && r.layer[i] === r.layer[i] ? ` \u00b7 layer ${selLayer + 1}: ${fmt(r.layer[i], 6)}` : '');
    } else {
      $('sg-readout').textContent = 'Wheel to zoom, drag to pan, double-click to show all';
    }
    ctx.restore();
  }

  let hoverX = null, panStart = null;
  const sgCanvas = $('sg-canvas');
  sgCanvas.addEventListener('pointermove', e => {
    hoverX = e.clientX - sgCanvas.getBoundingClientRect().left;
    if (panStart && result && !result.error) {
      const L = previewLayout(), dt = (e.clientX - panStart.x) / (L.x1 - L.x0) * (panStart.view[1] - panStart.view[0]);
      view = [panStart.view[0] - dt, panStart.view[1] - dt];
    }
    drawPreview();
  });
  sgCanvas.addEventListener('pointerleave', () => { hoverX = null; drawPreview(); });
  sgCanvas.addEventListener('pointerdown', e => {
    if (!result || result.error) return;
    const L = previewLayout();
    panStart = { x: e.clientX, view: [L.a, L.b] };
    sgCanvas.setPointerCapture(e.pointerId);
  });
  sgCanvas.addEventListener('pointerup', e => { panStart = null; sgCanvas.releasePointerCapture(e.pointerId); });
  sgCanvas.addEventListener('dblclick', () => { view = null; drawPreview(); });
  sgCanvas.addEventListener('wheel', e => {
    if (!result || result.error) return;
    e.preventDefault();
    const L = previewLayout(), t = L.fromX(e.clientX - sgCanvas.getBoundingClientRect().left);
    const k = e.deltaY < 0 ? 0.8 : 1.25;
    const minSpan = 4 / Math.max(result.fs, 1e-9), full = result.t1 - result.t0;
    let span = Math.max(minSpan, (L.b - L.a) * k);
    if (span >= full) { view = null; drawPreview(); return; }
    const pos = (t - L.a) / (L.b - L.a);
    view = [t - pos * span, t - pos * span + span];
    drawPreview();
  }, { passive: false });
  $('sg-zoom-reset').addEventListener('click', () => { view = null; drawPreview(); });

  // ------------------------------------------------------------------ envelope editor
  const EV = { left: 40, right: 12, top: 10, bottom: 24 };
  const envCanvas = $('sg-env-canvas');
  let envDrag = null;

  const curLayer = () => cfg.layers[selLayer] || null;
  // Length (s) the envelope's 0..1 spans: the repeat period, or the layer's active span.
  function envLength(L) {
    const rep = Number(L.envelope.repeat);
    if (L.envelope.repeat !== '' && rep > 0) return rep;
    const r = result && !result.error ? result : null;
    const T0 = r ? r.t0 : Number(cfg.timing.start) || 0;
    const T1 = r ? r.t1 : T0 + (Number(cfg.timing.duration) || 1);
    const s = L.start === '' ? T0 : Number(L.start), e = L.end === '' ? T1 : Number(L.end);
    return e > s ? e - s : 1;
  }

  function renderEnvelopeControls() {
    const L = curLayer();
    if (!L) return;
    const env = L.envelope;
    $('sg-env-on').checked = !!env.enabled;
    $('sg-env-interp').value = env.interp || 'linear';
    $('sg-env-repeat').value = env.repeat === '' || env.repeat == null ? '' : env.repeat;
    $('sg-envelope').classList.toggle('off', !env.enabled);
    if (selPoint >= env.points.length) selPoint = -1;
    updatePointFields();
    drawEnvelope();
  }

  function updatePointFields() {
    const L = curLayer(), q = L && L.envelope.points[selPoint];
    $('sg-pt-time').disabled = $('sg-pt-value').disabled = !q;
    $('sg-pt-delete').disabled = !q || L.envelope.points.length <= 2;
    $('sg-pt-time').value = q ? +(q.x * envLength(L)).toPrecision(8) : '';
    $('sg-pt-value').value = q ? +q.y.toPrecision(8) : '';
  }

  function envAxes(L, H) {
    const ys = L.envelope.points.map(q => q.y);
    let lo = Math.min(0, ...ys), hi = Math.max(1, ...ys);
    const pad = (hi - lo) * 0.08;
    return { lo: lo - (lo < 0 ? pad : 0), hi: hi + pad };
  }

  function envLayout() {
    const { ctx, W, H } = setupCanvas(envCanvas), L = curLayer();
    const x0 = EV.left, x1 = W - EV.right, y0 = EV.top, y1 = H - EV.bottom;
    const ax = envDrag ? envDrag.axes : envAxes(L, H);
    return {
      ctx, W, H, x0, x1, y0, y1, ax,
      toX: u => x0 + u * (x1 - x0), toY: v => y1 - (v - ax.lo) / (ax.hi - ax.lo) * (y1 - y0),
      fromX: x => Math.min(1, Math.max(0, (x - x0) / (x1 - x0))), fromY: y => ax.lo + (y1 - y) / (y1 - y0) * (ax.hi - ax.lo)
    };
  }

  function drawEnvelope() {
    const L = curLayer();
    const { ctx, W, H } = setupCanvas(envCanvas);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    if (!L) return;
    const G = envLayout(), { x0, x1, y0, y1, toX, toY, ax } = G, env = L.envelope;
    const len = envLength(L);
    ctx.lineWidth = 1;
    drawYAxis(ctx, ax.lo, ax.hi, x0, x1, y0, y1);
    drawXAxis(ctx, 0, len, x0, x1, y0, y1, env.repeat !== '' && Number(env.repeat) > 0 ? 's (each repeat)' : 's from layer start');
    ctx.strokeStyle = '#aaa';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    const f = E.envelopeFunction({ ...env, enabled: true, repeat: '' }, 1);
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    ctx.fillStyle = env.enabled ? 'rgba(47,111,202,0.12)' : 'rgba(0,0,0,0.04)';
    ctx.strokeStyle = env.enabled ? '#2f6fca' : '#aaa';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, toY(0));
    for (let x = x0; x <= x1; x++) ctx.lineTo(x, toY(f((x - x0) / (x1 - x0))));
    ctx.lineTo(x1, toY(0));
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    for (let x = x0; x <= x1; x++) { const y = toY(f((x - x0) / (x1 - x0))); if (x === x0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
    ctx.stroke();
    ctx.restore();
    env.points.forEach((q, i) => {
      ctx.beginPath();
      ctx.arc(toX(q.x), toY(q.y), i === selPoint ? 5.5 : 4, 0, 2 * Math.PI);
      ctx.fillStyle = i === selPoint ? '#d9480f' : env.enabled ? '#2f6fca' : '#999';
      ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    });
  }

  function hitPoint(G, mx, my) {
    const pts = curLayer().envelope.points;
    let best = -1, bd = 64;
    pts.forEach((q, i) => { const d = (G.toX(q.x) - mx) ** 2 + (G.toY(q.y) - my) ** 2; if (d < bd) { bd = d; best = i; } });
    return best;
  }
  // Points stay sorted by time; the first and last stay at the ends so the envelope covers the whole layer.
  function movePoint(i, u, v) {
    const pts = curLayer().envelope.points;
    const lo = i > 0 ? pts[i - 1].x : 0, hi = i < pts.length - 1 ? pts[i + 1].x : 1;
    pts[i].x = i === 0 ? 0 : i === pts.length - 1 ? 1 : Math.min(hi, Math.max(lo, u));
    pts[i].y = v;
  }
  function enableEnvelope() {
    const L = curLayer();
    if (!L.envelope.enabled) { L.envelope.enabled = true; $('sg-env-on').checked = true; $('sg-envelope').classList.remove('off'); renderLayers(); }
  }
  function envChanged() { updatePointFields(); drawEnvelope(); schedulePreview(true); }

  envCanvas.addEventListener('pointerdown', e => {
    const L = curLayer();
    if (!L || e.button !== 0) return;
    const rect = envCanvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const G = envLayout();
    let i = hitPoint(G, mx, my);
    if (i < 0) {
      if (mx < G.x0 - 4 || mx > G.x1 + 4 || my < G.y0 - 4 || my > G.y1 + 4) return;
      const u = G.fromX(mx), pts = L.envelope.points;
      i = pts.findIndex(q => q.x > u);
      if (i <= 0) i = pts.length - 1;   // never insert before the first or after the last point
      pts.splice(i, 0, { x: u, y: Math.max(G.ax.lo, Math.min(G.ax.hi, G.fromY(my))) });
      enableEnvelope();
    }
    selPoint = i;
    envDrag = { axes: G.ax };
    envCanvas.setPointerCapture(e.pointerId);
    envCanvas.focus();
    envChanged();
  });
  envCanvas.addEventListener('pointermove', e => {
    const L = curLayer();
    if (!L) return;
    const rect = envCanvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top;
    if (!envDrag) { envCanvas.style.cursor = hitPoint(envLayout(), mx, my) >= 0 ? 'grab' : 'crosshair'; return; }
    const G = envLayout();
    movePoint(selPoint, G.fromX(mx), Math.max(G.ax.lo, Math.min(G.ax.hi, +G.fromY(my).toPrecision(4))));
    enableEnvelope();
    updatePointFields();
    drawEnvelope();
    schedulePreview(true);
  });
  envCanvas.addEventListener('pointerup', e => {
    if (!envDrag) return;
    envDrag = null;
    envCanvas.releasePointerCapture(e.pointerId);
    drawEnvelope();
  });
  function deletePoint() {
    const L = curLayer();
    if (!L || selPoint < 0 || L.envelope.points.length <= 2) return;
    const pts = L.envelope.points;
    pts.splice(selPoint, 1);
    pts[0].x = 0; pts[pts.length - 1].x = 1;
    selPoint = Math.min(selPoint, pts.length - 1);
    envChanged();
  }
  envCanvas.addEventListener('dblclick', e => {
    const rect = envCanvas.getBoundingClientRect();
    const i = hitPoint(envLayout(), e.clientX - rect.left, e.clientY - rect.top);
    if (i >= 0) { selPoint = i; deletePoint(); }
  });
  envCanvas.addEventListener('keydown', e => {
    if (e.key === 'Delete' || e.key === 'Backspace') { deletePoint(); e.preventDefault(); }
  });
  $('sg-pt-delete').addEventListener('click', deletePoint);
  $('sg-pt-time').addEventListener('change', () => {
    const L = curLayer(), v = Number($('sg-pt-time').value);
    if (!L || selPoint < 0 || !Number.isFinite(v)) return;
    movePoint(selPoint, v / envLength(L), L.envelope.points[selPoint].y);
    enableEnvelope();
    envChanged();
  });
  $('sg-pt-value').addEventListener('input', () => {
    const L = curLayer(), v = Number($('sg-pt-value').value);
    if (!L || selPoint < 0 || $('sg-pt-value').value === '' || !Number.isFinite(v)) return;
    L.envelope.points[selPoint].y = v;
    enableEnvelope();
    drawEnvelope();
    schedulePreview(true);
  });
  $('sg-env-on').addEventListener('change', () => {
    const L = curLayer();
    if (!L) return;
    L.envelope.enabled = $('sg-env-on').checked;
    $('sg-envelope').classList.toggle('off', !L.envelope.enabled);
    renderLayers();
    drawEnvelope();
    schedulePreview(true);
  });
  $('sg-env-interp').addEventListener('change', () => { const L = curLayer(); if (L) { L.envelope.interp = $('sg-env-interp').value; enableEnvelope(); envChanged(); } });
  $('sg-env-repeat').addEventListener('input', () => {
    const L = curLayer();
    if (!L) return;
    L.envelope.repeat = numOrBlank($('sg-env-repeat').value);
    envChanged();
  });
  $('sg-env-preset').addEventListener('change', () => {
    const L = curLayer(), p = E.ENV_PRESETS.find(q => q.id === $('sg-env-preset').value);
    $('sg-env-preset').value = '';
    if (!L || !p) return;
    L.envelope.points = p.points.map(([x, y]) => ({ x, y: +y.toPrecision(6) }));
    L.envelope.interp = p.interp || 'linear';
    selPoint = -1;
    enableEnvelope();
    renderEnvelopeControls();
    schedulePreview(true);
  });
  $('sg-adsr-apply').addEventListener('click', () => {
    const L = curLayer();
    if (!L) return;
    const v = id => Number($(id).value);
    L.envelope.points = E.adsrPoints(v('sg-adsr-a'), v('sg-adsr-d'), v('sg-adsr-s'), v('sg-adsr-r'), envLength(L));
    selPoint = -1;
    enableEnvelope();
    renderEnvelopeControls();
    schedulePreview(true);
  });

  // ------------------------------------------------------------------ static controls
  function fillTypeSelect(s) {
    s.textContent = '';
    let group = null;
    for (const T of E.TYPES) {
      if (!group || group.label !== T.group) { group = document.createElement('optgroup'); group.label = T.group; s.appendChild(group); }
      group.appendChild(new Option(T.name, T.id));
    }
  }
  fillTypeSelect($('sg-add-type'));
  fillTypeSelect($('sg-type'));
  $('sg-add-type').value = 'white';
  for (const o of E.OPS) $('sg-op').add(new Option(`${o.symbol}  ${o.name}`, o.id));
  for (const [v, t] of E.ENV_INTERP) $('sg-env-interp').add(new Option(t, v));
  $('sg-env-preset').add(new Option('Choose…', ''));
  for (const p of E.ENV_PRESETS) $('sg-env-preset').add(new Option(p.name, p.id));
  $('sg-adsr-a').value = 0.1; $('sg-adsr-d').value = 0.2; $('sg-adsr-s').value = 0.7; $('sg-adsr-r').value = 0.3;

  // ------------------------------------------------------------------ events
  for (const id of ['sg-name', 'sg-units', 'sg-rate', 'sg-duration', 'sg-start', ...Object.values(outFields)]) $(id).addEventListener('input', readTop);
  $('sg-colour').addEventListener('input', () => { cfg.color = $('sg-colour').value; drawPreview(); });
  $('sg-timebase').addEventListener('change', () => {
    const v = $('sg-timebase').value;
    const ch = numericChannels().find(c => String(c.id) === v);
    if (ch) {
      cfg.timing.source = 'channel';
      cfg.timing.channel = channelRef(ch);
      if (!cfg.units) cfg.units = $('sg-units').value = ch.units;
    } else if (v !== 'missing') cfg.timing.source = 'custom';
    view = null;
    renderTiming();
    schedulePreview(true);
  });
  const useRange = r => {
    if (!r) return;
    const a = Math.min(r[0], r[1]) / 1000, b = Math.max(r[0], r[1]) / 1000;
    $('sg-start').value = +a.toPrecision(8);
    $('sg-duration').value = +(b - a).toPrecision(8);
    view = null;
    readTop();
  };
  $('sg-use-view').addEventListener('click', () => useRange(hooks.ranges().view));
  $('sg-use-bars').addEventListener('click', () => useRange(hooks.ranges().bars));

  function layersChanged() { selPoint = -1; renderLayers(); renderLayerEditor(); schedulePreview(true); }
  $('sg-add').addEventListener('click', () => {
    const L = E.defaultLayer($('sg-add-type').value);
    if (L.type === 'channel') {
      const ch = hooks.selectedChannel();
      const pick = ch && !ch.isString ? ch : numericChannels()[0];
      if (pick) L.params.channel = channelRef(pick);
    }
    selLayer = cfg.layers.length ? selLayer + 1 : 0;
    cfg.layers.splice(selLayer, 0, L);
    layersChanged();
  });
  $('sg-dup').addEventListener('click', () => {
    const L = cfg.layers[selLayer];
    if (!L) return;
    cfg.layers.splice(selLayer + 1, 0, clone(L));
    selLayer++;
    layersChanged();
  });
  $('sg-remove').addEventListener('click', () => {
    if (!cfg.layers.length) return;
    cfg.layers.splice(selLayer, 1);
    selLayer = Math.max(0, Math.min(selLayer, cfg.layers.length - 1));
    layersChanged();
  });
  const moveLayer = d => {
    const j = selLayer + d;
    if (j < 0 || j >= cfg.layers.length) return;
    [cfg.layers[selLayer], cfg.layers[j]] = [cfg.layers[j], cfg.layers[selLayer]];
    selLayer = j;
    layersChanged();
  };
  $('sg-up').addEventListener('click', () => moveLayer(-1));
  $('sg-down').addEventListener('click', () => moveLayer(1));
  $('sg-type').addEventListener('change', () => {
    const L = curLayer();
    if (!L) return;
    E.changeLayerType(L, $('sg-type').value);
    if (L.type === 'channel') {
      const ch = hooks.selectedChannel();
      const pick = ch && !ch.isString ? ch : numericChannels()[0];
      if (pick) L.params.channel = channelRef(pick);
    }
    renderLayers();
    renderLayerEditor();
    schedulePreview(true);
  });
  $('sg-op').addEventListener('change', () => { const L = curLayer(); if (L) { L.op = $('sg-op').value; renderLayers(); schedulePreview(true); } });
  for (const [id, key] of [['sg-lstart', 'start'], ['sg-lend', 'end']]) {
    $(id).addEventListener('input', () => {
      const L = curLayer();
      if (!L) return;
      L[key] = numOrBlank($(id).value);
      renderLayers();
      updatePointFields();
      schedulePreview(true);
    });
  }
  $('sg-show-layer').addEventListener('change', () => schedulePreview(true));

  $('sg-preset').addEventListener('change', () => applyPreset($('sg-preset').value));
  $('sg-preset-save').addEventListener('click', () => {
    const name = (prompt('Preset name:', cfg.name || 'My signal') || '').trim();
    if (!name) return;
    const user = loadUserPresets();
    if (user[name] && !confirm(`Replace the preset "${name}"?`)) return;
    user[name] = clone(cfg);
    saveUserPresets(user);
    fillPresetList();
    $('sg-preset').value = `u:${name}`;
    $('sg-preset-delete').disabled = false;
  });
  $('sg-preset-delete').addEventListener('click', () => {
    const v = $('sg-preset').value;
    if (!v.startsWith('u:') || !confirm(`Delete the preset "${v.slice(2)}"?`)) return;
    const user = loadUserPresets();
    delete user[v.slice(2)];
    saveUserPresets(user);
    fillPresetList();
  });

  // Enter in a field must not submit (and so close) the dialog; it just commits the value.
  dlg.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
      e.preventDefault();
      e.target.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  new ResizeObserver(() => { if (dlg.open) { drawPreview(); drawEnvelope(); } }).observe($('sg-canvas'));
  new ResizeObserver(() => { if (dlg.open) drawEnvelope(); }).observe(envCanvas);
  dlg.addEventListener('close', () => {
    clearTimeout(previewTimer);
    try { if (cfg) localStorage.setItem(LS_LAST, JSON.stringify(cfg)); } catch (e) { /* ignore */ }
    result = null;
    editing = null;
  });

  // ------------------------------------------------------------------ output
  const GEN = 'signal generator';
  const isGenerated = obj => obj && obj.properties.get('source') === GEN;
  function generatorCollection() {
    const m = hooks.manager();
    let col = m.collections.find(isGenerated);
    if (!col) {
      col = m.addCollection();
      col.addProperty('label', 'Signal Generator', F.DataType.String);
      col.addProperty('source', GEN, F.DataType.String);
    }
    return col;
  }
  function newDataSet(times, name) {
    const ds = generatorCollection().addDataSet();
    ds.addProperty('label', `${name} (${fmt(cfg.timing.rate)} Hz)`, F.DataType.String);
    ds.addProperty('source', GEN, F.DataType.String);
    ds.setSampleTimesMs(times);
    return ds;
  }
  function removeIfEmpty(ds) {
    if (ds.channelList.length || !isGenerated(ds)) return;
    const col = ds.parent;
    col.remove(ds);
    if (isGenerated(col) && !col.datasets.length) hooks.manager().remove(col);
  }

  function commit(update) {
    // Re-point references at the channels they resolve to now, so the saved settings stay current.
    if (cfg.timing.channel) { const c = resolveChannel(cfg.timing.channel); if (c) cfg.timing.channel = channelRef(c); }
    for (const L of cfg.layers) if (L.type === 'channel' && L.params.channel) { const c = resolveChannel(L.params.channel); if (c) L.params.channel = channelRef(c); }
    let r;
    try { r = runGenerate(-1); } catch (e) { alert(e.message || String(e)); return; }
    if (!r.values.length) return;
    const name = cfg.name.trim() || 'Signal';
    hooks.checkpoint(update ? 'Update Signal' : 'Signal Generator');
    let ch;
    if (update && editing) {
      ch = editing;
      const old = ch.parent;
      if (r.ref) {
        if (old !== r.ref.parent) { old.remove(ch); removeIfEmpty(old); r.ref.parent.addChannel(ch); }
        ch.timeShift = r.ref.timeShift;
      } else if (isGenerated(old) && old.channelList.length === 1) {
        old.setSampleTimesMs(r.times);
        old.properties.set('label', `${name} (${fmt(cfg.timing.rate)} Hz)`);
        ch.timeShift = 0;
      } else {
        old.remove(ch);
        removeIfEmpty(old);
        newDataSet(r.times, name).addChannel(ch);
        ch.timeShift = 0;
      }
      ch.setNumericData(r.values, F.DataType.Double);
      ch.calculateMaxMin();
    } else {
      const ds = r.ref ? r.ref.parent : newDataSet(r.times, name);
      ch = F.readerUtils.addChannel(ds, r.values, name, cfg.units);
      ch.timeShift = r.ref ? r.ref.timeShift : 0;
      // Built on a loaded channel: use its scale so the two overlay exactly. Otherwise fit the screen.
      const base = cfg.layers.find(L => L.enabled && L.type === 'channel' && ['add', 'replace'].includes(L.op));
      const src = base && resolveChannel(base.params.channel);
      if (src) {
        ch.vertScale = Math.max(F.MIN_SCALE, src.vertScale * Math.abs(src.conversion || 1));
        ch.axisOffset = src.axisOffset;
        ch.decimal = src.decimal;
      } else ch.autoScaleData(hooks.viewportHeight());
      ch.zero = 0;
    }
    ch.labelStr = name;
    ch.units = cfg.units;
    ch.color = F.colour.hexToColour(cfg.color);
    ch.conversion = 1;
    ch.properties.setOrAdd('num samples', String(r.values.length), F.DataType.String);
    ch.properties.setOrAdd('signal', cfg.layers.filter(L => L.enabled).map((L, i) => `${i ? opSymbol(L.op) + ' ' : ''}${E.layerSummary(L)}`).join(' ') || '(empty)', F.DataType.String);
    ch.properties.setOrAdd('generator', JSON.stringify(cfg), F.DataType.String);
    ch.updateProperties();
    hooks.commit(ch, { isNew: !(update && editing) });
    dlg.close('ok');
  }
  $('sg-create').addEventListener('click', () => commit(false));
  $('sg-update').addEventListener('click', () => commit(true));

  $('sg-csv').addEventListener('click', () => {
    let r;
    try { r = runGenerate(-1); } catch (e) { alert(e.message || String(e)); return; }
    const head = `Time (s),${(cfg.name || 'Signal').replace(/[,\r\n]/g, ' ')}${cfg.units ? ` (${cfg.units.replace(/[,()\r\n]/g, ' ')})` : ''}`;
    const parts = [head];
    for (let i = 0; i < r.values.length; i++) {
      const v = r.values[i];
      parts.push(`${+(r.times[i] / 1000).toPrecision(12)},${v === v ? v : ''}`);
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([parts.join('\n')], { type: 'text/csv' }));
    a.download = `${(cfg.name || 'signal').replace(/[\\/:*?"<>|]+/g, '_')}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  // ------------------------------------------------------------------ open
  function uniqueName(base) {
    const names = new Set(hooks.manager().channels().map(c => c.labelStr));
    if (!names.has(base)) return base;
    const stem = base.replace(/\s+\d+$/, '');
    for (let k = 2; ; k++) if (!names.has(`${stem} ${k}`)) return `${stem} ${k}`;
  }

  function open() {
    if (!hooks) return;
    const sel = hooks.selectedChannel();
    editing = null;
    let fromChannel = null;
    if (sel && sel.properties.exists('generator')) {
      try { fromChannel = JSON.parse(sel.properties.get('generator')); } catch (e) { fromChannel = null; }
    }
    if (fromChannel) {
      editing = sel;
      cfg = normalise(fromChannel);
      cfg.name = sel.labelStr;
      cfg.units = sel.units;
      cfg.color = F.colour.colourToHex(sel.color);
    } else {
      let last = null;
      try { last = JSON.parse(localStorage.getItem(LS_LAST) || 'null'); } catch (e) { last = null; }
      cfg = normalise(last || E.defaultConfig());
      cfg.name = uniqueName(cfg.name || 'Signal');
      cfg.color = F.colour.colourToHex(F.colour.strToColour(''));
    }
    selLayer = 0; selPoint = -1; view = null; result = null;
    $('sg-update').hidden = !editing;
    $('sg-update').textContent = editing ? `Update "${editing.labelStr}"` : 'Update channel';
    $('sg-create').textContent = editing ? 'Create new channel' : 'Create channel';
    $('sg-create').classList.toggle('primary', !editing);
    $('sg-update').classList.toggle('primary', !!editing);
    $('sg-edit-note').textContent = editing ? `Editing the settings of the generated channel "${editing.labelStr}".` : '';
    $('sg-title').textContent = editing ? `Signal Generator \u2013 ${editing.labelStr}` : 'Signal Generator';
    fillPresetList();
    dlg.returnValue = '';
    dlg.showModal();
    renderAll();
  }

  F.siggen = {
    init(h) { hooks = h; },
    open,
    // For automated tests.
    _state: () => ({ cfg, result, editing, selLayer, selPoint })
  };
})(window.Fuse = window.Fuse || {});
