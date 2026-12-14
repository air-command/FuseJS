// Video overlay export: renders data channels as a sequence of transparent PNG frames that can be composited
// over video. Each element shows a channel either as a label/value pair or as a graph with a pip that moves
// along the curve. Frames are drawn and PNG-encoded in Web Workers (OffscreenCanvas) so the UI stays responsive.
'use strict';
(function (F) {
  const $ = id => document.getElementById(id);

  // ================================================================== shared drawing core
  // Self-contained: its source is injected into the export workers, so it must not use any outer variables.
  function overlayCore(scope) {
    const CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
    function crc32(u8) {
      let c = -1;
      for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
      return (c ^ -1) >>> 0;
    }

    function rgba(hex, a) {
      const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
      const n = m ? parseInt(m[1], 16) : 0;
      const alpha = a == null ? 1 : Math.max(0, Math.min(1, a));
      return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
    }
    const fontOf = (el, size) => `${el.bold ? 'bold ' : ''}${Math.max(1, size)}px ${el.fontFamily || 'Arial'}, sans-serif`;

    function formatNumber(el, v) {
      return v.toFixed(Math.max(0, Math.min(10, el.decimals | 0)));
    }
    function valueText(el, v) {
      if (typeof v === 'string') return v;
      if (v == null || v !== v) return '\u2014';
      const s = formatNumber(el, v);
      return el.showUnits && el.units ? `${s} ${el.units}` : s;
    }

    function roundRect(ctx, x, y, w, h, r) {
      r = Math.max(0, Math.min(r, w / 2, h / 2));
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }

    function setShadow(ctx, el, on) {
      if (on && el.shadow) {
        ctx.shadowColor = rgba(el.shadowColor, el.shadowOpacity);
        ctx.shadowBlur = Math.max(0, +el.shadowBlur || 0);
        ctx.shadowOffsetX = +el.shadowX || 0;
        ctx.shadowOffsetY = +el.shadowY || 0;
      } else {
        ctx.shadowColor = 'rgba(0,0,0,0)';
        ctx.shadowBlur = ctx.shadowOffsetX = ctx.shadowOffsetY = 0;
      }
    }

    function drawBackground(ctx, el) {
      if (!(el.bgOpacity > 0)) return;
      setShadow(ctx, el, false);
      ctx.fillStyle = rgba(el.bgColor, el.bgOpacity);
      roundRect(ctx, el.x, el.y, el.w, el.h, el.radius);
      ctx.fill();
    }

    // One text row: label on the left and value on the right, or the value alone with the chosen alignment.
    function drawRow(ctx, el, x, y, w, h, value, showLabel, showValue) {
      ctx.font = fontOf(el, el.fontSize);
      ctx.fillStyle = el.textColor;
      ctx.textBaseline = 'middle';
      const cy = y + h / 2;
      const text = showValue ? valueText(el, value) : '';
      if (showLabel && el.label) {
        const maxV = w * 0.7;
        const vw = text ? Math.min(maxV, ctx.measureText(text).width) : 0;
        ctx.textAlign = 'left';
        ctx.fillText(el.label, x, cy, Math.max(1, w - vw - (text ? el.fontSize * 0.5 : 0)));
        if (text) {
          ctx.textAlign = 'right';
          ctx.fillText(text, x + w, cy, maxV);
        }
      } else if (text) {
        const align = el.align || 'left';
        ctx.textAlign = align;
        ctx.fillText(text, align === 'left' ? x : align === 'right' ? x + w : x + w / 2, cy, Math.max(1, w));
      }
    }

    function drawValueElement(ctx, el, value) {
      drawBackground(ctx, el);
      setShadow(ctx, el, true);
      const p = el.padding;
      drawRow(ctx, el, el.x + p, el.y, el.w - 2 * p, el.h, value, el.showLabel, true);
    }

    function drawGraphElement(ctx, el, value, t) {
      drawBackground(ctx, el);
      const p = el.padding;
      const titleH = el.showLabel || el.showValue ? el.fontSize * 1.3 : 0;
      if (titleH) {
        setShadow(ctx, el, true);
        drawRow(ctx, el, el.x + p, el.y + p, el.w - 2 * p, titleH, value, el.showLabel, el.showValue);
      }
      const px = el.x + p, pw = el.w - 2 * p;
      const py = el.y + p + (titleH ? titleH + p * 0.5 : 0), ph = el.y + el.h - p - py;
      const c = el.curve;
      if (pw < 2 || ph < 2 || !c || !c.xs.length) return;

      let lo = c.ymin, hi = c.ymax;
      if (!(lo <= hi)) { lo = -1; hi = 1; }
      if (!(hi > lo)) { lo -= 1; hi += 1; }
      const X = fx => px + fx * pw;
      const Y = v => py + ph - (v - lo) / (hi - lo) * ph;

      if (el.showAxis) {
        setShadow(ctx, el, true);
        ctx.font = fontOf(el, Math.round(el.fontSize * 0.6));
        ctx.fillStyle = el.textColor;
        ctx.textAlign = 'left';
        const u = el.showUnits && el.units ? ` ${el.units}` : '';
        ctx.textBaseline = 'top';
        ctx.fillText(formatNumber(el, c.ymax) + u, px + 2, py, pw);
        ctx.textBaseline = 'bottom';
        ctx.fillText(formatNumber(el, c.ymin) + u, px + 2, py + ph, pw);
      }

      const span = el.t1 - el.t0;
      const fx = span > 0 ? (t - el.t0) / span : 0;
      const cut = fx < 0 ? px : fx > 1 ? px + pw : X(fx);
      const path = curvePath(c, X, Y);
      ctx.lineWidth = Math.max(0.5, el.lineWidth);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = el.lineColor;
      setShadow(ctx, el, true);
      // Past portion at full strength, the rest faded.
      const parts = [[px, cut, 1], [cut, px + pw, el.futureOpacity]];
      for (const [a, b, alpha] of parts) {
        if (!(b > a) || !(alpha > 0)) continue;
        ctx.save();
        ctx.beginPath();
        ctx.rect(a, el.y, b - a, el.h);
        ctx.clip();
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.stroke(path);
        ctx.restore();
      }

      if (typeof value === 'number' && value === value && fx >= 0 && fx <= 1) {
        const x = X(fx), y = Math.max(py, Math.min(py + ph, Y(value)));
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, el.pipSize), 0, 2 * Math.PI);
        ctx.fillStyle = el.pipColor;
        ctx.fill();
        setShadow(ctx, el, false);
        ctx.lineWidth = Math.max(1, el.lineWidth * 0.5);
        ctx.strokeStyle = el.lineColor;
        ctx.stroke();
      }
    }

    function curvePath(c, X, Y) {
      const path = new Path2D();
      let pen = false;
      for (let k = 0; k < c.xs.length; k++) {
        const v = c.ys[k];
        if (v !== v) { pen = false; continue; }
        const x = X(c.xs[k]), y = Y(v);
        if (pen) path.lineTo(x, y); else { path.moveTo(x, y); pen = true; }
      }
      return path;
    }

    // values[i] is the value of element i at time t (number, string or NaN); time elements compute their own.
    function drawFrame(ctx, scene, t, values) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, scene.width, scene.height);
      scene.elements.forEach((el, i) => {
        ctx.save();
        const v = el.kind === 'time' ? (t - el.timeOrigin) / 1000 : values[i];
        if (el.mode === 'graph') drawGraphElement(ctx, el, v, t);
        else drawValueElement(ctx, el, v);
        ctx.restore();
      });
    }

    scope.OverlayCore = { crc32, drawFrame, rgba };
  }

  // Frame renderer used inside each worker (also runs on the main thread as a fallback).
  function overlayWorker(scope) {
    const core = scope.OverlayCore;
    let job = null, canvas = null, ctx = null;
    function makeCanvas(w, h) {
      if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      return c;
    }
    function encode(c) {
      if (c.convertToBlob) return c.convertToBlob({ type: 'image/png' });
      return new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error('PNG encoding failed.'))), 'image/png'));
    }
    scope.onmessage = async e => {
      const m = e.data;
      try {
        if (m.type === 'init') {
          job = m.job;
          canvas = makeCanvas(job.scene.width, job.scene.height);
          ctx = canvas.getContext('2d');
          if (!ctx || typeof Path2D === 'undefined') throw new Error('2D canvas drawing is not available here.');
          scope.postMessage({ type: 'ready' });
        } else if (m.type === 'frame') {
          const i = m.index;
          core.drawFrame(ctx, job.scene, job.start + i * job.step, job.series.map(s => (s ? s[i] : null)));
          const buffer = await (await encode(canvas)).arrayBuffer();
          const crc = core.crc32(new Uint8Array(buffer));
          scope.postMessage({ type: 'frame', index: i, buffer, crc }, [buffer]);
        }
      } catch (err) {
        scope.postMessage({ type: 'error', message: String((err && err.message) || err) });
      }
    };
  }

  const coreScope = {};
  overlayCore(coreScope);
  const core = coreScope.OverlayCore;
  const WORKER_SOURCE = `'use strict';(${overlayCore})(self);(${overlayWorker})(self);`;

  // ================================================================== model
  const SIZE_PRESETS = [
    ['3840x2160', '4K UHD (3840 \u00d7 2160)'], ['2560x1440', 'QHD (2560 \u00d7 1440)'],
    ['1920x1080', 'Full HD (1920 \u00d7 1080)'], ['1280x720', 'HD (1280 \u00d7 720)'],
    ['1080x1920', 'Vertical Full HD (1080 \u00d7 1920)'], ['1080x1080', 'Square (1080 \u00d7 1080)'], ['custom', 'Custom']
  ];
  const FPS_PRESETS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
  const FONTS = [
    ['Arial', 'Arial'], ['"Segoe UI"', 'Segoe UI'], ['Verdana', 'Verdana'], ['Tahoma', 'Tahoma'],
    ['"Trebuchet MS"', 'Trebuchet MS'], ['Impact', 'Impact'], ['Georgia', 'Georgia'],
    ['"Courier New"', 'Courier New'], ['Consolas', 'Consolas'], ['monospace', 'Monospace']
  ];
  // Style keys measured in pixels; they are scaled when the frame size changes.
  const PIXEL_KEYS = ['fontSize', 'radius', 'padding', 'shadowBlur', 'shadowX', 'shadowY', 'lineWidth', 'pipSize'];
  const STYLE_KEYS = ['fontFamily', 'bold', 'textColor', 'bgColor', 'bgOpacity', 'shadow', 'shadowColor', 'shadowOpacity',
    'pipColor', 'futureOpacity', 'showAxis', ...PIXEL_KEYS];
  const SAVED_KEYS = ['mode', 'x', 'y', 'w', 'h', 'label', 'units', 'showLabel', 'showUnits', 'showValue', 'decimals', 'align',
    'lineColor', 'graphRange', 'timeOrigin', ...STYLE_KEYS];
  const MIN_SIZE = 16, MAX_FRAME = 8192, SNAP_PX = 8;
  const ZIP_PART_BYTES = 2e9, ZIP_PART_FILES = 65000;

  function defaultSettings() {
    return { width: 1920, height: 1080, fps: 30, range: 'all', prefix: 'overlay', snap: true, margin: 48, scaleLayout: true };
  }
  let settings = defaultSettings();
  let elements = [];
  let nextElementId = 1;
  let hooks = { manager: () => new F.DataManager(), markDirty() {}, ranges: () => ({ all: [0, 0], view: [0, 0], bars: null }), fileName: () => '' };

  const isNumericChannel = ch => !!ch && !ch.isString;
  const elementKindOf = el => (el.kind === 'time' ? 'time' : el.channel.isString ? 'string' : 'numeric');

  function autoDecimals(ch) {
    if (!isNumericChannel(ch)) return 2;
    ch.calculateMaxMin();
    const range = (ch.maxValue - ch.minValue) * Math.abs(ch.conversion || 1);
    return Math.min(4, Math.max(ch.decimal, F.decimalsFor(F.niceStep(range / 1000))));
  }

  function modeDefaults(mode, s) {
    return mode === 'graph'
      ? { w: Math.round(640 * s), h: Math.round(320 * s), fontSize: Math.round(32 * s) }
      : { w: Math.round(540 * s), h: Math.round(88 * s), fontSize: Math.round(44 * s) };
  }

  function newElement(source, mode) {
    const s = settings.height / 1080;
    const isTime = source === 'time';
    if (isTime || (source && source.isString)) mode = 'value';
    const el = {
      id: nextElementId++,
      kind: isTime ? 'time' : 'channel',
      channel: isTime ? null : source,
      mode,
      x: settings.margin, y: settings.margin,
      label: isTime ? 'Time' : (source.labelStr || 'Channel'),
      units: isTime ? 's' : (source.units || ''),
      showLabel: true, showUnits: true, showValue: true,
      decimals: isTime ? 2 : autoDecimals(source),
      align: 'left',
      fontFamily: 'Arial', bold: true, textColor: '#ffffff',
      bgColor: '#000000', bgOpacity: 0.4, radius: Math.round(10 * s), padding: Math.round(16 * s),
      shadow: true, shadowColor: '#000000', shadowOpacity: 0.85,
      shadowBlur: Math.round(6 * s), shadowX: Math.round(2 * s), shadowY: Math.round(2 * s),
      lineColor: isTime ? '#ffffff' : F.colour.colourToHex(source.color),
      lineWidth: Math.max(1, Math.round(4 * s)), pipSize: Math.max(2, Math.round(10 * s)), pipColor: '#ffffff',
      futureOpacity: 0.35, graphRange: 'export', showAxis: true,
      timeOrigin: 'data'
    };
    Object.assign(el, modeDefaults(el.mode, s));
    // Stack below the lowest existing element, wrapping to the top when out of room.
    const bottom = elements.reduce((m, e) => Math.max(m, e.y + e.h), 0);
    if (elements.length) el.y = bottom + Math.round(16 * s);
    if (el.y + el.h > settings.height - settings.margin) el.y = settings.margin;
    clampElement(el);
    return el;
  }

  function clampElement(el) {
    const W = settings.width, H = settings.height;
    el.w = Math.round(Math.max(MIN_SIZE, Math.min(W, el.w)));
    el.h = Math.round(Math.max(MIN_SIZE, Math.min(H, el.h)));
    el.x = Math.round(Math.max(0, Math.min(W - el.w, el.x)));
    el.y = Math.round(Math.max(0, Math.min(H - el.h, el.y)));
  }

  // Elements whose channel has been deleted from the document are dropped.
  function pruneElements() {
    const live = new Set(hooks.manager().channels());
    const before = elements.length;
    elements = elements.filter(el => el.kind === 'time' || live.has(el.channel));
    if (selected && !elements.includes(selected)) selected = null;
    return before !== elements.length;
  }

  // ------------------------------------------------------------------ sampling
  // Linearly interpolated, zero-corrected and converted value (as shown by the cursor readout); NaN outside the data.
  function valueAt(ch, t) {
    const times = ch.parent.sampleTimes, d = ch.data, n = Math.min(times.length, d.length);
    if (!n) return NaN;
    const tt = t - ch.timeShift;
    if (!(tt >= times[0] && tt <= times[n - 1])) return NaN;
    const i = F.lowerBound(times, tt, n);
    let v;
    if (i === 0 || times[i] === tt) v = d[i];
    else {
      const a = d[i - 1], b = d[i], ta = times[i - 1], tb = times[i];
      if (a !== a) v = b;
      else if (b !== b) v = a;
      else v = tb > ta ? a + (b - a) * (tt - ta) / (tb - ta) : b;
    }
    return (v - ch.zero) * (ch.conversion || 1);
  }

  // Most recent event string at time t.
  function stringAt(ch, t) {
    const times = ch.parent.sampleTimes, n = Math.min(times.length, ch.strings.length);
    const tt = t - ch.timeShift;
    let i = F.lowerBound(times, tt, n);
    if (i >= n || times[i] > tt) i--;
    return i >= 0 ? ch.strings[i] : '';
  }

  function sampleElement(el, t) {
    if (el.kind === 'time') return null;
    return el.channel.isString ? stringAt(el.channel, t) : valueAt(el.channel, t);
  }

  function channelExtent(ch) {
    const times = ch.parent.sampleTimes, n = Math.min(times.length, ch.length);
    if (!n) return [0, 0];
    return [times[0] + ch.timeShift, ch.parent.getMaxTime() + ch.timeShift];
  }

  // Min/max-decimated curve of a channel between t0 and t1; xs are fractions of the span, ys displayed values.
  const curveCache = new Map();
  function buildCurve(ch, t0, t1, columns = 1000) {
    const key = `${ch.id}|${t0}|${t1}|${ch.length}|${ch.timeShift}|${ch.zero}|${ch.conversion}`;
    const hit = curveCache.get(key);
    if (hit) return hit;
    const times = ch.parent.sampleTimes, d = ch.data, n = Math.min(times.length, d.length);
    const shift = ch.timeShift, zero = ch.zero, conv = ch.conversion || 1, span = t1 - t0;
    const xs = [], ys = [];
    let ymin = Infinity, ymax = -Infinity;
    const push = (t, v) => {
      const fx = (t + shift - t0) / span, y = (v - zero) * conv;
      xs.push(fx); ys.push(y);
      if (y === y && fx >= 0 && fx <= 1) { if (y < ymin) ymin = y; if (y > ymax) ymax = y; }
    };
    if (n && span > 0) {
      const i0 = Math.max(0, F.lowerBound(times, t0 - shift, n) - 1);
      const i1 = Math.min(n - 1, F.lowerBound(times, t1 - shift, n));
      if (i1 - i0 + 1 <= columns * 2) {
        for (let i = i0; i <= i1; i++) push(times[i], d[i]);
      } else {
        let col = NaN, lo = Infinity, hi = -Infinity, loT = 0, hiT = 0, colT = 0;
        const flush = () => {
          if (col !== col) return;
          if (lo > hi) push(colT, NaN);
          else if (loT <= hiT) { push(loT, lo); if (hiT !== loT) push(hiT, hi); }
          else { push(hiT, hi); push(loT, lo); }
        };
        for (let i = i0; i <= i1; i++) {
          const c = Math.floor((times[i] + shift - t0) / span * columns);
          if (c !== col) { flush(); col = c; lo = Infinity; hi = -Infinity; colT = times[i]; }
          const v = d[i];
          if (v < lo) { lo = v; loT = times[i]; }
          if (v > hi) { hi = v; hiT = times[i]; }
        }
        flush();
      }
    }
    const curve = { xs: Float32Array.from(xs), ys: Float32Array.from(ys), ymin, ymax };
    if (curveCache.size > 64) curveCache.clear();
    curveCache.set(key, curve);
    return curve;
  }

  // ------------------------------------------------------------------ ranges and scene
  function availableRanges() {
    const r = hooks.ranges();
    return { all: r.all, view: r.view, bars: r.bars };
  }
  function exportRange() {
    const r = availableRanges();
    const range = r[settings.range] || r.all;
    return [Math.min(range[0], range[1]), Math.max(range[0], range[1])];
  }
  function frameCount([a, b]) {
    return b > a ? Math.floor((b - a) * settings.fps / 1000 + 1e-9) + 1 : 0;
  }

  // Plain, cloneable description of what to draw (no references to model objects).
  function buildScene(range) {
    const out = [];
    for (const el of elements) {
      const e = { kind: el.kind };
      for (const k of SAVED_KEYS) e[k] = el[k];
      e.timeOrigin = el.timeOrigin === 'export' ? range[0] : 0;
      if (el.kind === 'channel' && el.mode === 'graph' && isNumericChannel(el.channel)) {
        const [t0, t1] = el.graphRange === 'channel' ? channelExtent(el.channel) : range;
        e.t0 = t0; e.t1 = t1;
        e.curve = buildCurve(el.channel, t0, t1);
      } else if (e.mode === 'graph') {
        e.mode = 'value';
      }
      out.push(e);
    }
    return { width: settings.width, height: settings.height, elements: out };
  }

  // ================================================================== serialisation (.fus)
  function channelPath(manager, ch) {
    for (let c = 0; c < manager.collections.length; c++) {
      const col = manager.collections[c];
      for (let d = 0; d < col.datasets.length; d++) {
        const k = col.datasets[d].channelList.indexOf(ch);
        if (k >= 0) return { collection: c, dataset: d, channel: k, label: ch.labelStr };
      }
    }
    return null;
  }

  function toJSON() {
    pruneElements();
    const manager = hooks.manager();
    const out = {
      width: settings.width, height: settings.height, fps: settings.fps, range: settings.range,
      prefix: settings.prefix, snap: settings.snap, margin: settings.margin, elements: []
    };
    for (const el of elements) {
      const source = el.kind === 'time' ? { time: true } : channelPath(manager, el.channel);
      if (!source) continue;
      const e = { source };
      for (const k of SAVED_KEYS) e[k] = el[k];
      out.elements.push(e);
    }
    return out;
  }

  function resolveSource(manager, src) {
    if (!src) return null;
    if (src.time) return 'time';
    const ch = manager.collections[src.collection]?.datasets[src.dataset]?.channelList[src.channel];
    if (ch && (src.label == null || ch.labelStr === src.label)) return ch;
    return manager.channels().find(c => c.labelStr === src.label) || ch || null;
  }

  function fromJSON(json) {
    reset();
    if (!json || typeof json !== 'object') return;
    const num = (v, def, lo, hi) => (Number.isFinite(+v) && v !== '' && v != null ? Math.max(lo, Math.min(hi, +v)) : def);
    settings.width = Math.round(num(json.width, 1920, MIN_SIZE, MAX_FRAME));
    settings.height = Math.round(num(json.height, 1080, MIN_SIZE, MAX_FRAME));
    settings.fps = num(json.fps, 30, 0.1, 1000);
    if (['all', 'view', 'bars'].includes(json.range)) settings.range = json.range;
    if (typeof json.prefix === 'string' && json.prefix.trim()) settings.prefix = sanitizePrefix(json.prefix);
    if (typeof json.snap === 'boolean') settings.snap = json.snap;
    settings.margin = Math.round(num(json.margin, 48, 0, MAX_FRAME / 2));
    const manager = hooks.manager();
    for (const ej of Array.isArray(json.elements) ? json.elements : []) {
      const src = resolveSource(manager, ej.source);
      if (!src) continue;
      const el = newElement(src, ej.mode === 'graph' ? 'graph' : 'value');
      for (const k of SAVED_KEYS) {
        if (ej[k] === undefined || k === 'mode') continue;
        el[k] = typeof el[k] === 'number' ? (Number.isFinite(+ej[k]) ? +ej[k] : el[k]) : ej[k];
      }
      clampElement(el);
      elements.push(el);
    }
  }

  // A running export keeps going: it works on a snapshot taken when it started.
  function reset() {
    settings = defaultSettings();
    elements = [];
    selected = null;
    curveCache.clear();
  }

  const sanitizePrefix = s => String(s).trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'overlay';

  // ================================================================== dialog UI
  const dlg = $('dlg-overlay');
  const canvas = $('ov-canvas');
  const pctx = canvas.getContext('2d');
  const stage = $('ov-stage');
  const frameBox = $('ov-frame');
  const ui = {
    sizePreset: $('ov-size'), width: $('ov-width'), height: $('ov-height'), fpsPreset: $('ov-fps-preset'), fps: $('ov-fps'),
    scaleLayout: $('ov-scale-layout'), list: $('ov-elements'), addSource: $('ov-add-source'), addMode: $('ov-add-mode'),
    props: $('ov-props'), range: $('ov-range'), prefix: $('ov-prefix'), dest: $('ov-dest'), info: $('ov-info'),
    time: $('ov-time'), timeText: $('ov-time-text'), play: $('ov-play'), bg: $('ov-bg'), snap: $('ov-snap'), margin: $('ov-margin'),
    exportBtn: $('ov-export'), cancelBtn: $('ov-cancel'), progress: $('ov-progress'), progressText: $('ov-progress-text'),
    ffmpeg: $('ov-ffmpeg'), status: $('st-export')
  };
  for (const [v, t] of SIZE_PRESETS) ui.sizePreset.add(new Option(t, v));
  ui.fpsPreset.add(new Option('Custom', 'custom'));
  for (const f of FPS_PRESETS) ui.fpsPreset.add(new Option(`${f} fps`, String(f)));
  if (!window.showDirectoryPicker) {
    ui.dest.querySelector('[value="folder"]').disabled = true;
    ui.dest.value = 'zip';
  }

  let selected = null;
  let previewFrac = 0;
  let playing = null;
  let rafPreview = 0;

  function changed(rebuildList = false) {
    hooks.markDirty();
    if (rebuildList) renderList();
    requestPreview();
  }

  function open() {
    if (pruneElements()) hooks.markDirty();
    curveCache.clear();
    syncFrameControls();
    syncRangeOptions();
    fillSourceSelect();
    ui.prefix.value = settings.prefix;
    if (!settings.prefix || settings.prefix === 'overlay') {
      const base = (hooks.fileName() || '').replace(/\.[^.]*$/, '');
      if (base) ui.prefix.value = sanitizePrefix(`${base}_overlay`);
    }
    ui.snap.checked = settings.snap;
    ui.margin.value = settings.margin;
    renderList();
    renderProps();
    updateInfo();
    if (!dlg.open) dlg.showModal();
    fitCanvas();
    requestPreview();
  }

  // ------------------------------------------------------------------ frame settings
  function syncFrameControls() {
    ui.width.value = settings.width;
    ui.height.value = settings.height;
    const key = `${settings.width}x${settings.height}`;
    ui.sizePreset.value = SIZE_PRESETS.some(p => p[0] === key) ? key : 'custom';
    ui.fps.value = settings.fps;
    ui.fpsPreset.value = FPS_PRESETS.includes(settings.fps) ? String(settings.fps) : 'custom';
    ui.scaleLayout.checked = settings.scaleLayout;
    canvas.width = settings.width;
    canvas.height = settings.height;
  }

  // Keeps each element anchored to its nearest frame edge (or the centre) when the frame size changes.
  function rescaleLayout(oldW, oldH, W, H) {
    const s = Math.min(W / oldW, H / oldH);
    const anchor = (pos, size, oldLen, len) => {
      const c = pos + size / 2, ns = size * s;
      if (Math.abs(c - oldLen / 2) < oldLen * 0.02) return len / 2 - ns / 2;
      return c < oldLen / 2 ? pos * s : len - (oldLen - pos - size) * s - ns;
    };
    for (const el of elements) {
      const x = anchor(el.x, el.w, oldW, W), y = anchor(el.y, el.h, oldH, H);
      el.w *= s; el.h *= s; el.x = x; el.y = y;
      for (const k of PIXEL_KEYS) el[k] = Math.round(el[k] * s * 10) / 10;
    }
    settings.margin = Math.round(settings.margin * s);
    ui.margin.value = settings.margin;
  }

  function setFrameSize(W, H) {
    W = Math.round(Math.max(MIN_SIZE, Math.min(MAX_FRAME, W || 0)));
    H = Math.round(Math.max(MIN_SIZE, Math.min(MAX_FRAME, H || 0)));
    if (W === settings.width && H === settings.height) { syncFrameControls(); return; }
    if (settings.scaleLayout) rescaleLayout(settings.width, settings.height, W, H);
    settings.width = W; settings.height = H;
    for (const el of elements) clampElement(el);
    syncFrameControls();
    fitCanvas();
    renderProps();
    updateInfo();
    changed();
  }

  ui.sizePreset.addEventListener('change', () => {
    if (ui.sizePreset.value === 'custom') { ui.width.focus(); return; }
    const [w, h] = ui.sizePreset.value.split('x').map(Number);
    setFrameSize(w, h);
  });
  for (const inp of [ui.width, ui.height]) inp.addEventListener('change', () => setFrameSize(+ui.width.value, +ui.height.value));
  ui.scaleLayout.addEventListener('change', () => { settings.scaleLayout = ui.scaleLayout.checked; });

  function setFps(v) {
    if (!(v > 0) || v > 1000) { ui.fps.value = settings.fps; return; }
    settings.fps = v;
    ui.fps.value = v;
    ui.fpsPreset.value = FPS_PRESETS.includes(v) ? String(v) : 'custom';
    updateInfo();
    changed();
  }
  ui.fpsPreset.addEventListener('change', () => {
    if (ui.fpsPreset.value === 'custom') ui.fps.focus(); else setFps(+ui.fpsPreset.value);
  });
  ui.fps.addEventListener('change', () => setFps(+ui.fps.value));

  // ------------------------------------------------------------------ export range
  function syncRangeOptions() {
    const r = availableRanges();
    ui.range.querySelector('[value="bars"]').disabled = !r.bars;
    ui.range.value = settings.range === 'bars' && !r.bars ? 'all' : settings.range;
  }
  ui.range.addEventListener('change', () => {
    settings.range = ui.range.value;
    curveCache.clear();
    updateInfo();
    changed();
  });
  ui.prefix.addEventListener('change', () => {
    ui.prefix.value = settings.prefix = sanitizePrefix(ui.prefix.value);
    updateInfo();
    hooks.markDirty();
  });

  function fmtSeconds(ms) { return `${(ms / 1000).toFixed(3)} s`; }
  function digitsFor(frames) { return Math.max(6, String(Math.max(0, frames - 1)).length); }

  function updateInfo() {
    const range = exportRange(), frames = frameCount(range);
    ui.info.textContent = frames
      ? `${fmtSeconds(range[0])} \u2192 ${fmtSeconds(range[1])} (${fmtSeconds(range[1] - range[0])}) \u00b7 ` +
        `${frames.toLocaleString()} frames at ${settings.fps} fps \u00b7 ${settings.width} \u00d7 ${settings.height}`
      : 'The selected range is empty.';
    const prefix = sanitizePrefix(ui.prefix.value || settings.prefix);
    ui.ffmpeg.value = `ffmpeg -framerate ${settings.fps} -i ${prefix}_%0${digitsFor(frames)}d.png ` +
      '-c:v prores_ks -profile:v 4444 -pix_fmt yuva444p10le overlay.mov';
    updateTimeText();
  }

  // ------------------------------------------------------------------ element list
  function sourceName(el) { return el.kind === 'time' ? 'Time' : el.channel.labelStr || '(unnamed)'; }

  function fillSourceSelect() {
    const sel = ui.addSource;
    const prev = sel.value;
    sel.textContent = '';
    sel.add(new Option('Time', 'time'));
    for (const col of hooks.manager().collections) {
      for (const ds of col.datasets) {
        const group = document.createElement('optgroup');
        group.label = `${col.label || 'Collection'} / ${ds.label || 'Data set'}`;
        for (const ch of ds.channelList) group.appendChild(new Option(ch.labelStr || '(unnamed)', String(ch.id)));
        if (group.children.length) sel.appendChild(group);
      }
    }
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
    else if (sel.options.length > 1) sel.selectedIndex = 1;
    syncAddMode();
  }
  function channelById(id) { return hooks.manager().channels().find(c => String(c.id) === id) || null; }
  function syncAddMode() {
    const v = ui.addSource.value;
    const ch = v === 'time' ? null : channelById(v);
    const graphable = isNumericChannel(ch);
    ui.addMode.querySelector('[value="graph"]').disabled = !graphable;
    if (!graphable) ui.addMode.value = 'value';
  }
  ui.addSource.addEventListener('change', syncAddMode);

  $('ov-add').addEventListener('click', () => {
    const v = ui.addSource.value;
    const src = v === 'time' ? 'time' : channelById(v);
    if (!src) return;
    const el = newElement(src, ui.addMode.value);
    elements.push(el);
    selectElement(el);
    changed(true);
  });
  $('ov-remove').addEventListener('click', () => removeElement(selected));
  $('ov-up').addEventListener('click', () => moveElement(selected, 1));
  $('ov-down').addEventListener('click', () => moveElement(selected, -1));
  $('ov-copy-style').addEventListener('click', () => {
    if (!selected) return;
    for (const el of elements) if (el !== selected) for (const k of STYLE_KEYS) el[k] = selected[k];
    changed();
  });

  function removeElement(el) {
    const i = elements.indexOf(el);
    if (i < 0) return;
    elements.splice(i, 1);
    selectElement(elements[Math.min(i, elements.length - 1)] || null);
    changed(true);
  }
  // Moves an element up (+1, drawn later, on top) or down (-1) the drawing order.
  function moveElement(el, dir) {
    const i = elements.indexOf(el), j = i + dir;
    if (i < 0 || j < 0 || j >= elements.length) return;
    [elements[i], elements[j]] = [elements[j], elements[i]];
    changed(true);
  }

  function renderList() {
    const list = ui.list;
    list.textContent = '';
    // Topmost first, like a layers panel.
    for (const el of [...elements].reverse()) {
      const li = document.createElement('li');
      li.classList.toggle('selected', el === selected);
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = el.kind === 'time' ? '#888' : F.colour.colourToCss(el.channel.color);
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = el.label || sourceName(el);
      name.title = `${sourceName(el)} \u2013 ${el.mode === 'graph' ? 'graph' : 'value'}`;
      const kind = document.createElement('span');
      kind.className = 'kind';
      kind.textContent = el.mode === 'graph' ? 'Graph' : 'Value';
      li.append(sw, name, kind);
      li.addEventListener('click', () => selectElement(el));
      list.appendChild(li);
    }
    if (!elements.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No elements. Choose a channel above and click Add.';
      list.appendChild(li);
    }
    const i = elements.indexOf(selected);
    $('ov-remove').disabled = $('ov-copy-style').disabled = !selected;
    $('ov-up').disabled = !selected || i === elements.length - 1;
    $('ov-down').disabled = !selected || i <= 0;
  }

  function selectElement(el) {
    selected = el;
    renderList();
    renderProps();
    requestPreview();
  }

  // ------------------------------------------------------------------ element properties
  const posInputs = {};

  function field(el, f) {
    const label = document.createElement('label');
    label.className = f.type === 'check' ? 'check' : (f.wide ? 'wide' : '');
    const text = document.createElement('span');
    text.textContent = f.label;
    let input;
    if (f.type === 'select') {
      input = document.createElement('select');
      for (const [v, t] of f.options) input.add(new Option(t, v));
      input.value = String(el[f.key]);
    } else {
      input = document.createElement('input');
      input.type = { check: 'checkbox', color: 'color', number: 'number', range: 'range', text: 'text' }[f.type];
      if (f.type === 'check') input.checked = !!el[f.key];
      else if (f.type === 'range') { input.min = 0; input.max = 100; input.step = 1; input.value = Math.round(el[f.key] * 100); }
      else input.value = el[f.key];
      if (f.type === 'number') { input.step = f.step || 1; if (f.min != null) input.min = f.min; if (f.max != null) input.max = f.max; }
    }
    let out = null;
    if (f.type === 'range') {
      out = document.createElement('output');
      out.textContent = `${input.value}%`;
    }
    const apply = () => {
      let v;
      if (f.type === 'check') v = input.checked;
      else if (f.type === 'range') { v = +input.value / 100; out.textContent = `${input.value}%`; }
      else if (f.type === 'number') {
        v = parseFloat(input.value);
        if (!Number.isFinite(v)) return;
        if (f.min != null) v = Math.max(f.min, v);
        if (f.max != null) v = Math.min(f.max, v);
      } else v = input.value;
      el[f.key] = v;
      if (f.onSet) f.onSet(el, v);
      if (f.geometry) clampElement(el);
      if (f.rebuild) renderProps();
      changed(f.key === 'label' || f.key === 'mode');
    };
    input.addEventListener(f.type === 'select' || f.type === 'check' ? 'change' : 'input', apply);
    if (f.type === 'number') input.addEventListener('change', () => { input.value = el[f.key]; });
    if (f.geometry) posInputs[f.key] = input;
    if (f.type === 'check') label.append(input, text);
    else if (out) { const row = document.createElement('div'); row.className = 'range-row'; row.append(input, out); label.append(text, row); }
    else label.append(text, input);
    return label;
  }

  function propGroups(el) {
    const kind = elementKindOf(el);
    const graph = el.mode === 'graph';
    const s = settings.height / 1080;
    return [
      {
        title: kind === 'time' ? 'Time' : sourceName(el),
        fields: [
          kind === 'numeric' && {
            key: 'mode', label: 'Display', type: 'select', wide: true, rebuild: true,
            options: [['value', 'Value (label / value pair)'], ['graph', 'Graph with animated pip']],
            onSet: (e, v) => Object.assign(e, modeDefaults(v, s))
          },
          { key: 'label', label: 'Label', type: 'text' },
          { key: 'units', label: 'Units', type: 'text' },
          kind !== 'string' && { key: 'decimals', label: 'Decimals', type: 'number', min: 0, max: 10 },
          kind === 'time' && { key: 'timeOrigin', label: 'Time zero', type: 'select', options: [['data', 'Data time'], ['export', 'Start of export']] },
          { key: 'showLabel', label: graph ? 'Show label (title)' : 'Show label', type: 'check', rebuild: true },
          kind !== 'string' && { key: 'showUnits', label: 'Show units', type: 'check' },
          graph && { key: 'showValue', label: 'Show current value', type: 'check' },
          !graph && !el.showLabel && { key: 'align', label: 'Align', type: 'select', options: [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']] }
        ]
      },
      {
        title: 'Text',
        fields: [
          { key: 'fontFamily', label: 'Font', type: 'select', options: FONTS },
          { key: 'fontSize', label: 'Size (px)', type: 'number', min: 4, max: 1000 },
          { key: 'textColor', label: 'Colour', type: 'color' },
          { key: 'bold', label: 'Bold', type: 'check' }
        ]
      },
      graph && {
        title: 'Graph',
        fields: [
          { key: 'lineColor', label: 'Line colour', type: 'color' },
          { key: 'lineWidth', label: 'Line width', type: 'number', min: 0.5, max: 100, step: 0.5 },
          { key: 'pipColor', label: 'Pip colour', type: 'color' },
          { key: 'pipSize', label: 'Pip radius', type: 'number', min: 1, max: 200 },
          { key: 'futureOpacity', label: 'Line ahead of pip', type: 'range', wide: true },
          { key: 'graphRange', label: 'Time span', type: 'select', wide: true, options: [['export', 'Export range'], ['channel', 'Entire channel']] },
          { key: 'showAxis', label: 'Show min / max', type: 'check' }
        ]
      },
      {
        title: 'Background',
        fields: [
          { key: 'bgColor', label: 'Colour', type: 'color' },
          { key: 'bgOpacity', label: 'Opacity', type: 'range' },
          { key: 'radius', label: 'Corner radius', type: 'number', min: 0, max: 1000 },
          { key: 'padding', label: 'Padding', type: 'number', min: 0, max: 1000 }
        ]
      },
      {
        title: 'Drop shadow',
        fields: [
          { key: 'shadow', label: 'Enabled', type: 'check', wide: true },
          { key: 'shadowColor', label: 'Colour', type: 'color' },
          { key: 'shadowOpacity', label: 'Opacity', type: 'range' },
          { key: 'shadowBlur', label: 'Blur', type: 'number', min: 0, max: 200 },
          { key: 'shadowX', label: 'Offset X', type: 'number', min: -200, max: 200 },
          { key: 'shadowY', label: 'Offset Y', type: 'number', min: -200, max: 200 }
        ]
      },
      {
        title: 'Position and size (px)',
        fields: [
          { key: 'x', label: 'X', type: 'number', geometry: true },
          { key: 'y', label: 'Y', type: 'number', geometry: true },
          { key: 'w', label: 'Width', type: 'number', min: MIN_SIZE, geometry: true },
          { key: 'h', label: 'Height', type: 'number', min: MIN_SIZE, geometry: true }
        ]
      }
    ].filter(Boolean);
  }

  function renderProps() {
    const box = ui.props;
    box.textContent = '';
    for (const k of Object.keys(posInputs)) delete posInputs[k];
    if (!selected) {
      const p = document.createElement('p');
      p.className = 'desc';
      p.textContent = 'Select an element in the list or on the preview to edit it.';
      box.appendChild(p);
      return;
    }
    for (const g of propGroups(selected)) {
      const fs = document.createElement('fieldset');
      const lg = document.createElement('legend');
      lg.textContent = g.title;
      fs.appendChild(lg);
      for (const f of g.fields.filter(Boolean)) fs.appendChild(field(selected, f));
      box.appendChild(fs);
    }
  }

  function syncPosInputs() {
    if (!selected) return;
    for (const [k, inp] of Object.entries(posInputs)) if (document.activeElement !== inp) inp.value = selected[k];
  }

  // ------------------------------------------------------------------ preview
  function previewRange() { return exportRange(); }
  function previewTime() {
    const [a, b] = previewRange();
    return a + (b - a) * previewFrac;
  }
  function updateTimeText() {
    const range = previewRange(), frames = frameCount(range);
    const t = previewTime();
    const frame = frames ? Math.min(frames - 1, Math.round((t - range[0]) * settings.fps / 1000)) : 0;
    ui.timeText.textContent = `t = ${fmtSeconds(t)} \u00b7 frame ${frame.toLocaleString()} / ${Math.max(0, frames - 1).toLocaleString()}`;
  }

  function requestPreview() {
    if (!rafPreview) rafPreview = requestAnimationFrame(drawPreview);
  }

  let guides = [];
  function drawPreview() {
    rafPreview = 0;
    if (!dlg.open) return;
    const t = previewTime();
    const scene = buildScene(previewRange());
    core.drawFrame(pctx, scene, t, elements.map(el => sampleElement(el, t)));

    // Editing aids (never exported): safe margin, selection outline, resize handle and snap guides.
    const px = pxPerScreen();
    pctx.save();
    pctx.lineWidth = px;
    if (settings.margin > 0) {
      pctx.setLineDash([6 * px, 6 * px]);
      pctx.strokeStyle = 'rgba(255,255,255,0.35)';
      pctx.strokeRect(settings.margin, settings.margin, settings.width - 2 * settings.margin, settings.height - 2 * settings.margin);
      pctx.setLineDash([]);
    }
    for (const el of elements) {
      const sel = el === selected;
      pctx.strokeStyle = sel ? '#3d8bfd' : 'rgba(255,255,255,0.4)';
      pctx.lineWidth = (sel ? 2 : 1) * px;
      pctx.strokeRect(el.x, el.y, el.w, el.h);
      if (sel) {
        const hs = 10 * px;
        pctx.fillStyle = '#3d8bfd';
        pctx.fillRect(el.x + el.w - hs / 2, el.y + el.h - hs / 2, hs, hs);
      }
    }
    pctx.strokeStyle = '#ff3dbb';
    pctx.lineWidth = px;
    pctx.beginPath();
    for (const g of guides) {
      if (g.axis === 'x') { pctx.moveTo(g.pos, 0); pctx.lineTo(g.pos, settings.height); }
      else { pctx.moveTo(0, g.pos); pctx.lineTo(settings.width, g.pos); }
    }
    pctx.stroke();
    pctx.restore();
    updateTimeText();
  }

  function pxPerScreen() {
    const w = canvas.getBoundingClientRect().width;
    return w > 0 ? settings.width / w : 1;
  }

  function fitCanvas() {
    const W = stage.clientWidth, H = stage.clientHeight;
    if (!W || !H) return;
    const s = Math.min(W / settings.width, H / settings.height);
    frameBox.style.width = `${Math.max(1, Math.floor(settings.width * s))}px`;
    frameBox.style.height = `${Math.max(1, Math.floor(settings.height * s))}px`;
    $('ov-zoom').textContent = `Preview ${Math.round(s * 100)}%`;
    requestPreview();
  }
  new ResizeObserver(() => { if (dlg.open) fitCanvas(); }).observe(stage);

  ui.time.addEventListener('input', () => { previewFrac = +ui.time.value / +ui.time.max; requestPreview(); });

  function togglePlay() {
    if (playing) { stopPlay(); return; }
    const [a, b] = previewRange();
    if (!(b > a)) return;
    let last = performance.now();
    ui.play.textContent = '\u275a\u275a';
    ui.play.title = 'Pause';
    const step = now => {
      if (!playing) return;
      previewFrac += (now - last) / (b - a);
      last = now;
      if (previewFrac > 1) previewFrac = 0;
      ui.time.value = Math.round(previewFrac * +ui.time.max);
      drawPreview();
      playing = requestAnimationFrame(step);
    };
    playing = requestAnimationFrame(step);
  }
  function stopPlay() {
    if (playing) cancelAnimationFrame(playing);
    playing = null;
    ui.play.textContent = '\u25b6';
    ui.play.title = 'Play the preview in real time';
  }
  ui.play.addEventListener('click', togglePlay);

  // Preview backdrop (not exported).
  ui.bg.addEventListener('change', () => {
    if (ui.bg.value === 'image') { bgFile.value = ''; bgFile.click(); return; }
    applyBackdrop();
  });
  let backdropUrl = null, lastBg = 'checker';
  const bgFile = $('ov-bg-file');
  const revertBg = () => { if (ui.bg.value === 'image' && (!backdropUrl || lastBg !== 'image')) ui.bg.value = lastBg; };
  bgFile.addEventListener('cancel', revertBg);
  bgFile.addEventListener('change', () => {
    const f = bgFile.files[0];
    if (!f) { revertBg(); return; }
    if (backdropUrl) URL.revokeObjectURL(backdropUrl);
    backdropUrl = URL.createObjectURL(f);
    applyBackdrop();
  });
  function applyBackdrop() {
    lastBg = ui.bg.value;
    frameBox.dataset.bg = ui.bg.value;
    frameBox.style.backgroundImage = ui.bg.value === 'image' && backdropUrl ? `url("${backdropUrl}")` : '';
  }
  applyBackdrop();

  ui.snap.addEventListener('change', () => { settings.snap = ui.snap.checked; hooks.markDirty(); });
  ui.margin.addEventListener('change', () => {
    const v = Math.round(+ui.margin.value);
    settings.margin = Number.isFinite(v) ? Math.max(0, Math.min(Math.min(settings.width, settings.height) / 2, v)) : settings.margin;
    ui.margin.value = settings.margin;
    changed();
  });

  // ------------------------------------------------------------------ drag, resize and snapping
  let drag = null;   // { el, mode: 'move' | 'resize', dx, dy }

  function framePoint(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * settings.width / r.width, y: (e.clientY - r.top) * settings.height / r.height };
  }
  function hitTest(p) {
    const px = pxPerScreen(), hs = 8 * px;
    if (selected && Math.abs(p.x - (selected.x + selected.w)) <= hs && Math.abs(p.y - (selected.y + selected.h)) <= hs) {
      return { el: selected, mode: 'resize' };
    }
    for (let i = elements.length - 1; i >= 0; i--) {
      const el = elements[i];
      if (p.x >= el.x && p.x <= el.x + el.w && p.y >= el.y && p.y <= el.y + el.h) {
        const corner = Math.abs(p.x - (el.x + el.w)) <= hs && Math.abs(p.y - (el.y + el.h)) <= hs;
        return { el, mode: corner ? 'resize' : 'move' };
      }
    }
    return null;
  }

  function snapTargets(axis, except) {
    const len = axis === 'x' ? settings.width : settings.height, m = settings.margin;
    const t = [0, len / 2, len];
    if (m > 0) t.push(m, len - m);
    for (const el of elements) {
      if (el === except) continue;
      const a = axis === 'x' ? el.x : el.y, s = axis === 'x' ? el.w : el.h;
      t.push(a, a + s / 2, a + s);
    }
    return t;
  }
  // Returns the correction that snaps the closest of `edges` onto a target, or 0.
  function snapAxis(axis, edges, except) {
    const thr = SNAP_PX * pxPerScreen();
    let best = null;
    for (const target of snapTargets(axis, except)) {
      for (const e of edges) {
        const d = target - e;
        if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, pos: target };
      }
    }
    if (best) guides.push({ axis, pos: best.pos });
    return best ? best.d : 0;
  }

  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    canvas.focus({ preventScroll: true });
    const p = framePoint(e);
    const hit = hitTest(p);
    if (!hit) { selectElement(null); return; }
    if (hit.el !== selected) selectElement(hit.el);
    const el = hit.el;
    drag = hit.mode === 'move'
      ? { el, mode: 'move', dx: p.x - el.x, dy: p.y - el.y, moved: false }
      : { el, mode: 'resize', dx: p.x - (el.x + el.w), dy: p.y - (el.y + el.h), moved: false };
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener('pointermove', e => {
    const p = framePoint(e);
    if (!drag) {
      const hit = hitTest(p);
      canvas.style.cursor = hit ? (hit.mode === 'resize' ? 'nwse-resize' : 'move') : 'default';
      return;
    }
    const el = drag.el, snap = settings.snap && !e.altKey;
    guides = [];
    if (drag.mode === 'move') {
      let x = Math.max(0, Math.min(settings.width - el.w, p.x - drag.dx));
      let y = Math.max(0, Math.min(settings.height - el.h, p.y - drag.dy));
      if (snap) {
        x += snapAxis('x', [x, x + el.w / 2, x + el.w], el);
        y += snapAxis('y', [y, y + el.h / 2, y + el.h], el);
      }
      el.x = x; el.y = y;
    } else {
      let r = Math.max(el.x + MIN_SIZE, Math.min(settings.width, p.x - drag.dx));
      let b = Math.max(el.y + MIN_SIZE, Math.min(settings.height, p.y - drag.dy));
      if (snap) { r += snapAxis('x', [r], el); b += snapAxis('y', [b], el); }
      el.w = r - el.x; el.h = b - el.y;
    }
    clampElement(el);
    drag.moved = true;
    syncPosInputs();
    requestPreview();
  });

  function endDrag(e) {
    if (!drag) return;
    if (drag.moved) changed();
    drag = null;
    guides = [];
    if (e && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    requestPreview();
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', e => {
    if (!selected) return;
    const step = e.shiftKey ? 10 : 1;
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[e.key]) {
      selected.x += moves[e.key][0];
      selected.y += moves[e.key][1];
      clampElement(selected);
      syncPosInputs();
      changed();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      removeElement(selected);
    } else return;
    e.preventDefault();
  });

  // Enter in a text box must not submit (and close) the dialog form.
  dlg.querySelector('form').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); e.target.blur(); }
  });
  dlg.addEventListener('close', () => { stopPlay(); drag = null; guides = []; });

  // ================================================================== export
  let exportJob = null;

  function createWorker() {
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    const w = new Worker(url);
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return w;
  }
  // Same message protocol as a worker, but rendering on the main thread between other tasks.
  function createLocalWorker() {
    const fake = { onmessage: null, dead: false, terminate() { this.dead = true; } };
    const scope = {
      OverlayCore: core,
      postMessage: msg => setTimeout(() => { if (!fake.dead && fake.onmessage) fake.onmessage({ data: msg }); }, 0)
    };
    overlayWorker(scope);
    fake.postMessage = msg => setTimeout(() => { if (!fake.dead) scope.onmessage({ data: msg }); }, 0);
    return fake;
  }

  function initWorker(w, job) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The export worker did not start.')), 15000);
      w.onmessage = e => {
        clearTimeout(timer);
        if (e.data.type === 'ready') resolve(w);
        else reject(new Error(e.data.message || 'The export worker failed to start.'));
      };
      w.onerror = e => { clearTimeout(timer); if (e.preventDefault) e.preventDefault(); reject(new Error(e.message || 'The export worker failed to start.')); };
      w.postMessage({ type: 'init', job });
    });
  }

  async function startPool(job) {
    const count = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
    const tryWorker = async () => {
      const w = createWorker();
      try { return await initWorker(w, job); } catch (e) { w.terminate(); throw e; }
    };
    let first;
    try {
      if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') throw new Error('No OffscreenCanvas');
      first = await tryWorker();
    } catch (e) {
      // e.g. no OffscreenCanvas 2D support: render on the main thread, one frame per task.
      return { workers: [await initWorker(createLocalWorker(), job)], local: true };
    }
    const rest = await Promise.allSettled(Array.from({ length: count - 1 }, tryWorker));
    return { workers: [first, ...rest.filter(r => r.status === 'fulfilled').map(r => r.value)], local: false };
  }

  // ------------------------------------------------------------------ writers
  class FolderWriter {
    constructor(dir) { this.dir = dir; this.label = `folder "${dir.name}"`; }
    async add(name, data) {
      const fh = await this.dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    }
    async finish() {}
    abort() {}
  }

  // Uncompressed ("stored") ZIP; PNG data is already compressed. Large exports are split into several parts.
  class ZipWriter {
    constructor(base, download) {
      this.base = base; this.download = download; this.part = 0; this.files = [];
      const d = new Date();
      this.dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
      this.dosDate = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
      this.startPart();
      this.label = 'ZIP download';
    }
    startPart() { this.blobs = []; this.pending = []; this.pendingBytes = 0; this.central = []; this.offset = 0; this.count = 0; }
    async add(name, data, crc) {
      if (this.count && (this.offset + data.length + 1024 > ZIP_PART_BYTES || this.count >= ZIP_PART_FILES)) this.endPart(false);
      const nameBytes = new TextEncoder().encode(name);
      const local = new DataView(new ArrayBuffer(30 + nameBytes.length));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true);
      local.setUint16(10, this.dosTime, true);
      local.setUint16(12, this.dosDate, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      new Uint8Array(local.buffer, 30).set(nameBytes);

      const cen = new DataView(new ArrayBuffer(46 + nameBytes.length));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, this.dosTime, true);
      cen.setUint16(14, this.dosDate, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(42, this.offset, true);
      new Uint8Array(cen.buffer, 46).set(nameBytes);
      this.central.push(cen);

      this.pending.push(local, data);
      this.pendingBytes += local.byteLength + data.length;
      this.offset += local.byteLength + data.length;
      this.count++;
      // Hand the data over to a Blob regularly so the browser can move it out of the JS heap.
      if (this.pendingBytes > 64 * 1024 * 1024) this.consolidate();
    }
    consolidate() {
      if (this.pending.length) this.blobs.push(new Blob(this.pending));
      this.pending = []; this.pendingBytes = 0;
    }
    endPart(final) {
      this.consolidate();
      const cdSize = this.central.reduce((s, c) => s + c.byteLength, 0);
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, this.count, true);
      end.setUint16(10, this.count, true);
      end.setUint32(12, cdSize, true);
      end.setUint32(16, this.offset, true);
      const blob = new Blob([...this.blobs, ...this.central, end], { type: 'application/zip' });
      this.part++;
      const name = final && this.part === 1 ? `${this.base}.zip` : `${this.base}_part${this.part}.zip`;
      this.files.push(name);
      this.download(blob, name);
      this.startPart();
    }
    async finish() { if (this.count) this.endPart(true); }
    abort() { this.startPart(); }
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ------------------------------------------------------------------ export run
  async function startExport() {
    if (exportJob) return;
    if (!elements.length) { showResult('Add at least one element before exporting.', true); return; }
    const range = exportRange(), frames = frameCount(range);
    if (!frames) { showResult('The selected export range is empty.', true); return; }
    const prefix = settings.prefix = sanitizePrefix(ui.prefix.value);
    const dest = ui.dest.value;

    let writer;
    try {
      if (dest === 'folder') {
        // Must run first, while the click still counts as a user gesture.
        writer = new FolderWriter(await window.showDirectoryPicker({ id: 'fuse-overlay', mode: 'readwrite' }));
      } else {
        writer = new ZipWriter(prefix, download);
      }
    } catch (e) {
      if (e.name !== 'AbortError') showResult(`Could not open the destination: ${e.message || e}`, true);
      return;
    }

    const step = 1000 / settings.fps;
    const scene = buildScene(range);
    // Per-frame values are sampled here once, so later edits to the document don't affect a running export.
    const series = elements.map(el => {
      if (el.kind === 'time') return null;
      const out = el.channel.isString ? new Array(frames) : new Float64Array(frames);
      for (let i = 0; i < frames; i++) out[i] = sampleElement(el, range[0] + i * step);
      return out;
    });
    const job = { scene, series, start: range[0], step };
    const digits = digitsFor(frames);
    const nameOf = i => `${prefix}_${String(i).padStart(digits, '0')}.png`;

    const run = exportJob = { cancelled: false, frames, written: 0, started: performance.now(), writer, workers: [], error: null };
    setExportUi(true);
    showResult('');
    reportProgress();

    try {
      const pool = await startPool(job);
      run.workers = pool.workers;
      run.local = pool.local;
      if (run.cancelled) throw new Error('cancelled');
      await new Promise((resolve, reject) => {
        const results = new Map();
        const idle = [...run.workers];
        const maxAhead = run.workers.length * 3;
        let next = 0, flushing = false, settled = false;
        const fail = err => { if (!settled) { settled = true; reject(err); } };
        const pump = () => {
          while (!run.cancelled && idle.length && next < frames && next - run.written < maxAhead) {
            idle.pop().postMessage({ type: 'frame', index: next++ });
          }
        };
        const flush = async () => {
          if (flushing) return;
          flushing = true;
          try {
            while (!run.cancelled && results.has(run.written)) {
              const r = results.get(run.written);
              results.delete(run.written);
              await writer.add(nameOf(run.written), new Uint8Array(r.buffer), r.crc);
              run.written++;
              reportProgress();
            }
          } catch (err) {
            fail(err);
          } finally {
            flushing = false;
          }
          if (run.cancelled) fail(new Error('cancelled'));
          else if (run.written === frames) { settled = true; resolve(); } else pump();
        };
        run.abort = () => fail(new Error('cancelled'));
        for (const w of run.workers) {
          w.onmessage = e => {
            const m = e.data;
            if (m.type === 'frame') { results.set(m.index, m); idle.push(w); pump(); flush(); }
            else if (m.type === 'error') fail(new Error(m.message));
          };
          w.onerror = e => { if (e.preventDefault) e.preventDefault(); fail(new Error(e.message || 'Export worker error.')); };
        }
        pump();
      });
      await writer.finish();
      const secs = (performance.now() - run.started) / 1000;
      const where = writer instanceof ZipWriter ? writer.files.join(', ') : writer.label;
      showResult(`Exported ${frames.toLocaleString()} frames to ${where} in ${secs.toFixed(1)} s.`);
    } catch (e) {
      writer.abort();
      if (run.cancelled) showResult(`Export cancelled after ${run.written.toLocaleString()} frames.`, true);
      else showResult(`Export failed: ${e.message || e}`, true);
    } finally {
      for (const w of run.workers) w.terminate();
      exportJob = null;
      setExportUi(false);
    }
  }

  function cancelExport() {
    if (!exportJob) return;
    exportJob.cancelled = true;
    for (const w of exportJob.workers) w.terminate();
    if (exportJob.abort) exportJob.abort();
  }

  let lastProgress = 0;
  function reportProgress(force) {
    const run = exportJob;
    if (!run) return;
    const now = performance.now();
    if (!force && now - lastProgress < 100 && run.written < run.frames) return;
    lastProgress = now;
    const frac = run.written / run.frames;
    const secs = (now - run.started) / 1000;
    const rate = secs > 0 ? run.written / secs : 0;
    const eta = rate > 0 ? (run.frames - run.written) / rate : 0;
    ui.progress.value = frac;
    ui.progressText.textContent = `${run.written.toLocaleString()} / ${run.frames.toLocaleString()} frames` +
      (rate > 0 ? ` \u00b7 ${rate.toFixed(1)} fps \u00b7 ${Math.ceil(eta)} s left` : '') +
      (run.local ? ' \u00b7 main thread' : run.workers.length ? ` \u00b7 ${run.workers.length} workers` : '');
    ui.status.textContent = `Overlay export ${Math.floor(frac * 100)}%`;
  }

  function setExportUi(running) {
    ui.exportBtn.disabled = running;
    ui.cancelBtn.hidden = !running;
    ui.progress.hidden = !running;
    ui.status.hidden = !running;
    if (!running) ui.progressText.textContent = '';
  }
  function showResult(text, isError = false) {
    const el = $('ov-result');
    el.textContent = text;
    el.classList.toggle('error', isError);
  }

  ui.exportBtn.addEventListener('click', startExport);
  ui.cancelBtn.addEventListener('click', cancelExport);
  ui.status.addEventListener('click', () => open());
  $('ov-ffmpeg-copy').addEventListener('click', () => {
    ui.ffmpeg.select();
    if (navigator.clipboard) navigator.clipboard.writeText(ui.ffmpeg.value).catch(() => document.execCommand('copy'));
    else document.execCommand('copy');
  });
  window.addEventListener('beforeunload', e => {
    if (exportJob) { e.preventDefault(); e.returnValue = ''; }
  });

  function init(h) { hooks = Object.assign(hooks, h); }

  F.videoOverlay = {
    init, open, reset, toJSON, fromJSON,
    get exporting() { return !!exportJob; },
    // Exposed for testing.
    _internal: { core, valueAt, stringAt, buildCurve, buildScene, ZipWriter, get elements() { return elements; }, get settings() { return settings; }, startExport, newElement }
  };
})(window.Fuse = window.Fuse || {});
