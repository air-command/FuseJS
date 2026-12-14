// Node graph for chaining clone filters, like a colour-grading node tree: waveform (source) nodes feed filter nodes,
// which feed the Output node. Model, evaluation, persistence in .fus files and the editor UI shown in the Clone dialog.
'use strict';
(function (F) {
  const NODE_W = 172, PORT_Y0 = 36, PORT_DY = 22, SPARK_W = 154, SPARK_H = 34, COL_W = 214;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Colour, glyph and short name of each filter, so the stages of a chain are easy to tell apart.
  const FILTER_STYLES = {
    FilterAverage: { colour: '#2b8a3e', glyph: '\u2248', short: 'Average' },
    FilterUnitConversion: { colour: '#1971c2', glyph: '\u00d7k', short: 'Units' },
    FilterDerivative: { colour: '#d9480f', glyph: 'd/dt', short: 'Derivative' },
    FilterIntegral: { colour: '#9c36b5', glyph: '\u222b', short: 'Integral' },
    FilterCombine: { colour: '#b7791f', glyph: '\u03a3', short: 'Combine' },
    FilterTimeStretch: { colour: '#c2255c', glyph: '\u2194', short: 'Stretch' }
  };
  const COMBINE_GLYPHS = {
    average: 'x\u0304', sum: '+', subtract: '\u2212', multiply: '\u00d7', divide: '\u00f7', min: 'min', max: 'max', magnitude: '|v|'
  };
  const SOURCE_COLOUR = '#4a5568', OUTPUT_COLOUR = '#1a202c';

  function styleOf(node) {
    if (node.kind === 'source') return { colour: SOURCE_COLOUR, glyph: '\u223f', short: 'Waveform' };
    if (node.kind === 'output') return { colour: OUTPUT_COLOUR, glyph: '\u25c9', short: 'Output' };
    const s = FILTER_STYLES[node.filter] || { colour: '#6c757d', glyph: '?', short: node.filter };
    if (node.filter === 'FilterCombine' && node.options && COMBINE_GLYPHS[node.options.operation]) {
      return { ...s, glyph: COMBINE_GLYPHS[node.options.operation] };
    }
    return s;
  }

  const num = v => {
    const x = v == null || v === '' ? NaN : Number(v);
    return Number.isFinite(x) ? String(+x.toPrecision(4)).replace('-', '\u2212') : '?';
  };

  // Really short description of a filter node's settings, e.g. "5 samples" or "×0.3048 → m".
  function summarize(node, input, extraInputs = 0) {
    const o = node.options || {};
    const inUnits = input ? (input.units || '') : '';
    switch (node.filter) {
      case 'FilterAverage': return `${Math.trunc(o.windowSize)} samples`;
      case 'FilterUnitConversion': {
        const b = Number(o.offset) || 0;
        let s = `\u00d7${num(o.factor)}`;
        if (b) s += ` ${b < 0 ? '\u2212' : '+'} ${num(Math.abs(b))}`;
        const u = (o.units || '').trim();
        return u ? `${s} \u2192 ${u}` : s;
      }
      case 'FilterDerivative': {
        const u = (o.units || '').trim() || F.calculus.derivativeUnits(inUnits);
        return `window ${Math.trunc(o.windowSize) | 1} \u2192 ${u}`;
      }
      case 'FilterIntegral': {
        const u = (o.units || '').trim() || F.calculus.integralUnits(inUnits);
        const base = o.baseline === 'start' ? `\u2212mean ${num(o.baselineSeconds)} s`
          : o.baseline === 'value' ? `\u2212${num(o.baselineValue)}` : 'no baseline';
        return `${base} \u2192 ${u}`;
      }
      case 'FilterCombine': {
        const f = F.getFilter('FilterCombine');
        const op = f.operations.find(x => x.id === o.operation);
        const n = extraInputs + (op && (op.ordered || o.includeSelf !== false) ? 1 : 0);
        return `${op ? op.short : '?'} of ${n} input${n === 1 ? '' : 's'}`;
      }
      case 'FilterTimeStretch':
        switch (o.mode) {
          case 'percent': return `${num(o.percent)}% length`;
          case 'change': return `${Number(o.change) >= 0 ? '+' : ''}${num(o.change)}% length`;
          case 'duration': return `${num(o.duration)} s long`;
          case 'rate': return `${num(o.recordedRate)} \u2192 ${num(o.actualRate)} Hz`;
          default: return `times \u00d7${num(o.factor)}`;
        }
    }
    return '';
  }

  const copyOptions = o => (o ? JSON.parse(JSON.stringify(o)) : {});

  // ------------------------------------------------------------------ graph model
  // nodes: { id, kind: 'source' | 'filter' | 'output', x, y, channel (source), missingLabel (source), filter, options }
  // links: { from, to, port } - each input port takes one link; an output can feed many inputs.
  class Graph {
    constructor() { this.nodes = []; this.links = []; this.nextId = 1; }
    addNode(props) {
      const n = { x: 0, y: 0, ...props, id: this.nextId++ };
      if (n.kind === 'filter' && !n.options) n.options = F.getFilter(n.filter).defaults();
      this.nodes.push(n);
      return n;
    }
    node(id) { return this.nodes.find(n => n.id === id) || null; }
    get output() { return this.nodes.find(n => n.kind === 'output') || null; }
    linkAt(nodeId, port) { return this.links.find(l => l.to === nodeId && l.port === port) || null; }
    inputNode(node, port = 0) { const l = this.linkAt(node.id, port); return l ? this.node(l.from) : null; }
    extraLinks(node) { return this.links.filter(l => l.to === node.id && l.port >= 1).sort((a, b) => a.port - b.port); }
    // Combine nodes always show one spare input so another channel can be dropped on it.
    inputCount(node) {
      if (node.kind === 'source') return 0;
      if (node.kind === 'filter' && node.filter === 'FilterCombine') return this.extraLinks(node).length + 2;
      return 1;
    }
    // True when following the links downstream from `fromId` reaches `toId`.
    reaches(fromId, toId) {
      const seen = new Set(), stack = [fromId];
      while (stack.length) {
        const id = stack.pop();
        if (id === toId) return true;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const l of this.links) if (l.from === id) stack.push(l.to);
      }
      return false;
    }
    connect(fromId, toId, port) {
      const from = this.node(fromId), to = this.node(toId);
      if (!from || !to || from === to || from.kind === 'output' || to.kind === 'source') return false;
      if (this.reaches(toId, fromId)) return false;
      this.links = this.links.filter(l => !(l.to === toId && l.port === port));
      this.links.push({ from: fromId, to: toId, port });
      this.normalize(to);
      return true;
    }
    disconnect(link) { this.links = this.links.filter(l => l !== link); this.nodes.forEach(n => this.normalize(n)); }
    removeNode(id) {
      this.nodes = this.nodes.filter(n => n.id !== id);
      this.links = this.links.filter(l => l.from !== id && l.to !== id);
      this.nodes.forEach(n => this.normalize(n));
    }
    // Drops inputs a node no longer has and renumbers a Combine node's extra inputs 1..n.
    normalize(node) {
      if (node.kind !== 'filter') return;
      if (node.filter !== 'FilterCombine') {
        this.links = this.links.filter(l => !(l.to === node.id && l.port >= 1));
        return;
      }
      this.extraLinks(node).forEach((l, i) => { l.port = i + 1; });
    }
    hasFilters() { return this.nodes.some(n => n.kind === 'filter'); }
    clone() {
      const g = new Graph();
      g.nextId = this.nextId;
      g.nodes = this.nodes.map(n => ({ ...n, options: n.options ? copyOptions(n.options) : n.options }));
      g.links = this.links.map(l => ({ ...l }));
      return g;
    }
    // Following input 0 from the output, the source the result is based on (its sample times and data set).
    primarySource(node = this.output) {
      const seen = new Set();
      let n = node;
      while (n && !seen.has(n.id)) {
        if (n.kind === 'source') return n;
        seen.add(n.id);
        n = this.inputNode(n, 0);
      }
      return null;
    }
    // Column of each node: sources are 0, each filter is one more than its furthest input.
    stages() {
      const memo = new Map();
      const depth = (n, guard) => {
        if (memo.has(n.id)) return memo.get(n.id);
        if (guard.has(n.id)) return 0;
        guard.add(n.id);
        let d = 0;
        if (n.kind !== 'source') {
          const ins = this.links.filter(l => l.to === n.id).map(l => this.node(l.from)).filter(Boolean);
          d = ins.length ? 1 + Math.max(...ins.map(i => depth(i, guard))) : 1;
        }
        guard.delete(n.id);
        memo.set(n.id, d);
        return d;
      };
      for (const n of this.nodes) depth(n, new Set());
      return memo;
    }
  }

  function defaultGraph(channel) {
    const g = new Graph();
    const src = g.addNode({ kind: 'source', channel, x: 24, y: 70 });
    const out = g.addNode({ kind: 'output', x: 24 + 2 * COL_W, y: 70 });
    g.connect(src.id, out.id, 0);
    return g;
  }

  // ------------------------------------------------------------------ evaluation
  // Filters change their channel in place and some move it to a new data set, so every filter works on a copy in a
  // scratch data set that shares the input's sample times. `origin` is the real data set with the same sample times.
  function workCopy(src, scratch) {
    const c = src.clone();
    const ds = new F.DataSet();
    const p = src.parent;
    if (p) {
      ds.properties = p.properties.clone();
      ds.sampleTimes = p.sampleTimes;
      ds.monotonic = p.monotonic;
      ds.multiplier = p.multiplier;
      ds.origin = p.parent && p.parent.isScratch ? (p.origin || null) : p;
    } else ds.origin = null;
    scratch.addDataSet(ds);
    ds.addChannel(c);
    return c;
  }

  // env: { viewportHeight, isLive(channel) }. Returns { results: Map(nodeId -> { channel, steps } | { error }), scratch }.
  function evaluate(graph, env = {}) {
    const scratch = new F.DataCollection();
    scratch.isScratch = true;
    const results = new Map(), active = new Set();
    const isLive = env.isLive || (() => true);
    const upstreamError = r => { if (r.error) throw Object.assign(new Error('An input has an error.'), { upstream: true }); };
    function ev(node) {
      if (results.has(node.id)) return results.get(node.id);
      if (active.has(node.id)) return { error: 'The connections form a loop.' };
      active.add(node.id);
      let r;
      try {
        if (node.kind === 'source') {
          if (!node.channel || !isLive(node.channel)) throw new Error(`Missing waveform${node.missingLabel ? ` "${node.missingLabel}"` : ''}.`);
          r = { channel: node.channel, steps: [] };
        } else {
          const inNode = graph.inputNode(node, 0);
          if (!inNode) throw new Error(node.kind === 'output' ? 'Connect a node to the Output.' : 'The input is not connected.');
          const up = ev(inNode);
          upstreamError(up);
          if (node.kind === 'output') r = { channel: up.channel, steps: up.steps };
          else {
            const f = F.getFilter(node.filter);
            if (!f) throw new Error('Unknown filter.');
            let opts = node.options;
            if (f.id === 'FilterCombine') {
              const extras = graph.extraLinks(node).map(l => ev(graph.node(l.from)));
              extras.forEach(upstreamError);
              opts = { ...opts, channels: extras.map(e => e.channel), selfLabel: up.channel.labelStr };
            }
            const work = workCopy(up.channel, scratch);
            const before = work.properties.get('filter');
            f.apply(work, opts, env.viewportHeight || 0);
            const step = work.properties.get('filter');
            r = { channel: work, steps: step && step !== before ? [...up.steps, step] : up.steps };
          }
        }
      } catch (e) {
        r = { error: e.message || String(e), upstream: !!e.upstream };
      }
      active.delete(node.id);
      results.set(node.id, r);
      return r;
    }
    graph.nodes.forEach(ev);
    return { results, scratch };
  }

  // The output's channel in a scratch data set of its own (never the source channel itself), ready to be attached.
  function detachResult(channel, scratch) {
    return channel.parent && channel.parent.parent && channel.parent.parent.isScratch ? channel : workCopy(channel, scratch);
  }

  // ------------------------------------------------------------------ persistence (.fus)
  // Source channels are stored as their [collection, data set, channel] position in the file, plus their label.
  function toJSON(graph, pathOf) {
    return {
      version: 1,
      nodes: graph.nodes.map(n => {
        const o = { id: n.id, kind: n.kind, x: Math.round(n.x), y: Math.round(n.y) };
        if (n.kind === 'filter') {
          o.filter = n.filter;
          o.options = copyOptions(n.options);
          delete o.options.channels;
          delete o.options.channelIds;
        } else if (n.kind === 'source') {
          o.source = { path: n.channel ? pathOf(n.channel) : null, label: n.channel ? n.channel.labelStr : (n.missingLabel || '') };
        }
        return o;
      }),
      links: graph.links.map(l => ({ from: l.from, to: l.to, port: l.port }))
    };
  }

  function fromJSON(json, resolvePath) {
    if (!json || !Array.isArray(json.nodes)) return null;
    const g = new Graph();
    for (const nj of json.nodes) {
      const id = Math.trunc(nj.id);
      if (!(id > 0) || g.node(id)) continue;
      const n = { id, kind: nj.kind, x: +nj.x || 0, y: +nj.y || 0 };
      if (nj.kind === 'filter') {
        if (!F.getFilter(nj.filter)) continue;
        n.filter = nj.filter;
        n.options = { ...F.getFilter(nj.filter).defaults(), ...(nj.options || {}) };
      } else if (nj.kind === 'source') {
        const s = nj.source || {};
        n.channel = Array.isArray(s.path) ? resolvePath(s.path) : null;
        n.missingLabel = s.label || '';
      } else if (nj.kind !== 'output' || g.output) continue;
      g.nodes.push(n);
      g.nextId = Math.max(g.nextId, id + 1);
    }
    if (!g.output) g.addNode({ kind: 'output', x: 24 + 2 * COL_W, y: 70 });
    for (const l of Array.isArray(json.links) ? json.links : []) {
      const port = Math.max(0, Math.trunc(l.port) || 0);
      g.connect(Math.trunc(l.from), Math.trunc(l.to), port);
    }
    return g;
  }

  // ------------------------------------------------------------------ sparklines
  function timeRange(channels) {
    let lo = Infinity, hi = -Infinity;
    for (const ch of channels) {
      const ds = ch && ch.parent;
      if (!ds || !ds.sampleTimes.length || !ch.length) continue;
      const t = ds.sampleTimes;
      lo = Math.min(lo, (ds.monotonic ? t[0] : Math.min(...t.subarray(0, Math.min(t.length, 100000)))) + ch.timeShift);
      hi = Math.max(hi, ds.getMaxTime() + ch.timeShift);
    }
    return lo < hi ? [lo, hi] : null;
  }

  // Min/max of each pixel column over a shared time range, so a time stretch is visible as well as value changes.
  function drawSpark(canvas, ch, range, colour) {
    const dpr = window.devicePixelRatio || 1, w = SPARK_W, h = SPARK_H;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#fbfcfd';
    ctx.fillRect(0, 0, w, h);
    if (!ch || !range || ch.isString || !ch.parent) return;
    const t = ch.parent.sampleTimes, d = ch.data, n = Math.min(t.length, d.length), sh = ch.timeShift;
    const lo = new Float64Array(w).fill(Infinity), hi = new Float64Array(w).fill(-Infinity);
    const t0 = range[0], k = (w - 1) / (range[1] - range[0]);
    let vmin = Infinity, vmax = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = d[i];
      if (v !== v) continue;
      const x = Math.round((t[i] + sh - t0) * k);
      if (x < 0 || x >= w) continue;
      if (v < lo[x]) lo[x] = v;
      if (v > hi[x]) hi[x] = v;
      if (v < vmin) vmin = v;
      if (v > vmax) vmax = v;
    }
    if (!(vmax >= vmin)) return;
    const pad = 3, span = vmax - vmin || 1;
    const sign = (ch.conversion || 1) < 0 ? -1 : 1;
    const y = v => {
      const f = (v - vmin) / span;
      return pad + (sign > 0 ? 1 - f : f) * (h - 2 * pad);
    };
    if (vmin < 0 && vmax > 0) {
      ctx.fillStyle = '#dde2e8';
      ctx.fillRect(0, Math.round(y(0)), w, 1);
    }
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let started = false;
    for (let x = 0; x < w; x++) {
      if (!(hi[x] >= lo[x])) { started = false; continue; }
      const a = y(lo[x]), b = y(hi[x]);
      if (!started) { ctx.moveTo(x + 0.5, a); started = true; } else ctx.lineTo(x + 0.5, a);
      if (b !== a) ctx.lineTo(x + 0.5, b);
    }
    ctx.stroke();
  }

  // ------------------------------------------------------------------ editor UI
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const cssColour = c => (Array.isArray(c) ? F.colour.colourToCss(c) : c);

  class NodeEditor {
    // opts: { onOpen(node), env() -> { viewportHeight, isLive }, onEvaluated(evaluation) }
    constructor(root, opts) {
      this.root = root;
      this.opts = opts;
      this.graph = new Graph();
      this.channels = [];
      this.sel = null;
      this.pan = { x: 0, y: 0 };
      this.zoom = 1;
      this.eval = null;
      this.output = { name: '', colour: '#000080' };
      root.classList.add('ng-editor');
      root.innerHTML = `
        <div class="ng-main">
          <aside class="ng-palette">
            <div class="ng-pal-title">Waveforms<small>Drag onto a node input</small></div>
            <div class="ng-waves" role="list"></div>
            <div class="ng-pal-title">Add filter node<small>Inserted after the selected node</small></div>
            <div class="ng-filters"></div>
          </aside>
          <div class="ng-canvas" tabindex="0" aria-label="Filter node graph. Delete removes the selected node or connection.">
            <svg class="ng-svg"><g class="ng-pan"><g class="ng-links"></g><path class="ng-temp" d=""></path></g></svg>
            <div class="ng-world"></div>
            <div class="ng-tools">
              <button type="button" data-act="fit" title="Zoom to show every node (scroll the wheel to zoom)">Fit</button>
              <button type="button" data-act="layout" title="Arrange the nodes from left to right">Arrange</button>
              <button type="button" data-act="delete" title="Delete the selected node or connection (Delete key)">Delete</button>
            </div>
            <div class="ng-toast" hidden></div>
            <div class="ng-help">Click a node to edit it \u00b7 drag \u25cf outputs to inputs \u00b7 drag the background to pan</div>
          </div>
        </div>
        <div class="ng-chain" aria-live="polite"></div>`;
      const q = s => root.querySelector(s);
      this.wavesEl = q('.ng-waves');
      this.canvas = q('.ng-canvas');
      this.world = q('.ng-world');
      this.panG = q('.ng-pan');
      this.linksG = q('.ng-links');
      this.temp = q('.ng-temp');
      this.toast = q('.ng-toast');
      this.chainEl = q('.ng-chain');

      const filtersEl = q('.ng-filters');
      for (const f of F.filters) {
        const s = FILTER_STYLES[f.id];
        const chip = el('div', 'ng-fchip');
        chip.dataset.filter = f.id;
        chip.style.setProperty('--c', s.colour);
        chip.title = `${f.name}: ${f.description}`;
        chip.tabIndex = 0;
        chip.setAttribute('role', 'button');
        chip.append(el('span', 'g', s.glyph), el('span', 'n', f.name));
        filtersEl.appendChild(chip);
      }

      root.addEventListener('pointerdown', e => this.pointerDown(e));
      root.addEventListener('pointermove', e => this.pointerMove(e));
      root.addEventListener('pointerup', e => this.pointerUp(e));
      root.addEventListener('pointercancel', () => this.endDrag());
      root.addEventListener('click', e => this.click(e));
      this.canvas.addEventListener('wheel', e => this.wheel(e), { passive: false });
      root.addEventListener('change', e => {
        const s = e.target.closest('.ng-src-select');
        if (!s) return;
        const node = this.graph.node(+s.dataset.node);
        const ch = this.channels.find(c => String(c.ch.id) === s.value);
        if (node && ch) { node.channel = ch.ch; this.changed(); }
      });
      root.addEventListener('keydown', e => {
        if (e.target.closest('.ng-fchip') && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          this.addFilter(e.target.closest('.ng-fchip').dataset.filter);
        } else if (e.target === this.canvas && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault();
          this.deleteSelection();
        }
      });
    }

    // channels: [{ ch, path }] that can be used as waveform sources.
    load(graph, channels) {
      this.graph = graph;
      this.channels = channels;
      this.sel = null;
      this.pan = { x: 0, y: 0 };
      this.zoom = 1;
      this.eval = null;
      this.renderPalette();
      this.render();
      this.evaluateNow();
    }
    setOutput(name, colour) {
      this.output = { name, colour };
      this.render();
    }

    renderPalette() {
      this.wavesEl.textContent = '';
      if (!this.channels.length) this.wavesEl.appendChild(el('div', 'ng-empty', 'No channels loaded.'));
      for (const { ch, path } of this.channels) {
        const item = el('div', 'ng-wave');
        item.setAttribute('role', 'listitem');
        item.dataset.ch = ch.id;
        item.title = `${ch.labelStr}${path ? ` (${path})` : ''}\nDrag onto a node input, or click to add it to the graph.`;
        const sw = el('span', 'swatch');
        sw.style.background = cssColour(ch.color);
        const name = el('span', 'name', ch.labelStr || '(unnamed)');
        if (ch.units) name.appendChild(el('small', null, ` ${ch.units}`));
        const port = el('span', 'ng-port out');
        item.append(sw, name, port);
        this.wavesEl.appendChild(item);
      }
    }

    // ---------------------------------------------------------------- geometry
    outPos(n) { return { x: n.x + NODE_W, y: n.y + PORT_Y0 }; }
    inPos(n, port) { return { x: n.x, y: n.y + PORT_Y0 + port * PORT_DY }; }
    toWorld(clientX, clientY) {
      const r = this.canvas.getBoundingClientRect();
      return { x: (clientX - r.left - this.pan.x) / this.zoom, y: (clientY - r.top - this.pan.y) / this.zoom };
    }
    curve(a, b) {
      const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
      return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
    }
    nodeColour(n) {
      if (n.kind === 'source') return n.channel ? cssColour(n.channel.color) : '#868e96';
      if (n.kind === 'output') return this.output.colour;
      return styleOf(n).colour;
    }

    // ---------------------------------------------------------------- rendering
    render() {
      this.applyPan();
      this.renderNodes();
      this.renderLinks();
      this.renderChain();
    }
    applyPan() {
      const { x, y } = this.pan, z = this.zoom;
      this.world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
      this.panG.setAttribute('transform', `translate(${x} ${y}) scale(${z})`);
    }
    // Zooms and pans so every node is visible (never zooming in past 100%).
    fit() {
      const r = this.canvas.getBoundingClientRect();
      if (!r.width || !this.graph.nodes.length) return;
      const xs = this.graph.nodes.map(n => n.x), ys = this.graph.nodes.map(n => n.y);
      const x0 = Math.min(...xs) - 20, x1 = Math.max(...xs) + NODE_W + 20;
      const y0 = Math.min(...ys) - 44, y1 = Math.max(...ys) + 130;
      this.zoom = Math.max(0.35, Math.min(1, r.width / (x1 - x0), r.height / (y1 - y0)));
      this.pan = { x: (r.width - (x1 - x0) * this.zoom) / 2 - x0 * this.zoom, y: Math.min(0, (r.height - (y1 - y0) * this.zoom) / 2) + 30 - y0 * this.zoom };
      this.applyPan();
    }
    // True when the node lies within the visible part of the canvas.
    inView(n) {
      const r = this.canvas.getBoundingClientRect();
      const x = n.x * this.zoom + this.pan.x, y = n.y * this.zoom + this.pan.y;
      return x >= 0 && y >= 0 && x + NODE_W * this.zoom <= r.width && y + 90 * this.zoom <= r.height;
    }
    wheel(e) {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const z = Math.max(0.35, Math.min(1.6, this.zoom * Math.exp(-e.deltaY * 0.0015)));
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      this.pan.x = mx - (mx - this.pan.x) * z / this.zoom;
      this.pan.y = my - (my - this.pan.y) * z / this.zoom;
      this.zoom = z;
      this.applyPan();
    }

    resultOf(node) { return this.eval && node ? this.eval.results.get(node.id) : null; }

    renderNodes() {
      const g = this.graph;
      const stages = g.stages();
      const range = this.eval ? this.eval.range : null;
      this.world.textContent = '';
      for (const n of g.nodes) {
        const st = styleOf(n);
        const node = el('div', `ng-node ng-${n.kind}`);
        node.dataset.id = n.id;
        node.style.left = `${n.x}px`;
        node.style.top = `${n.y}px`;
        node.style.setProperty('--c', st.colour);
        if (this.sel && this.sel.node === n.id) node.classList.add('selected');

        const head = el('div', 'ng-head');
        head.appendChild(el('span', 'ng-glyph', st.glyph));
        const filter = n.kind === 'filter' ? F.getFilter(n.filter) : null;
        let title = st.short;
        if (n.kind === 'source') title = n.channel ? n.channel.labelStr || '(unnamed)' : (n.missingLabel || 'Waveform');
        head.appendChild(el('span', 'ng-title', title));
        if (n.kind === 'source' || n.kind === 'output') {
          const sw = el('span', 'ng-swatch');
          sw.style.background = this.nodeColour(n);
          head.insertBefore(sw, head.firstChild.nextSibling);
        }
        if (n.kind === 'filter') {
          const stage = el('span', 'ng-stage', String(stages.get(n.id) || ''));
          stage.title = 'Stage (number of filters from the waveform)';
          head.appendChild(stage);
        }
        if (n.kind !== 'output') {
          const del = el('button', 'ng-node-del', '\u00d7');
          del.type = 'button';
          del.title = 'Delete this node';
          del.dataset.node = n.id;
          head.appendChild(del);
        }
        node.appendChild(head);

        const r = this.resultOf(n);
        if (n.kind === 'source') {
          const sel = el('select', 'ng-src-select');
          sel.dataset.node = n.id;
          sel.title = 'Waveform';
          if (!n.channel || !this.channels.some(c => c.ch === n.channel)) {
            sel.add(new Option(n.channel ? n.channel.labelStr : `Missing: ${n.missingLabel || '?'}`, '', true, true));
            sel.options[0].disabled = true;
          }
          for (const { ch } of this.channels) sel.add(new Option(`${ch.labelStr || '(unnamed)'}${ch.units ? ` (${ch.units})` : ''}`, ch.id, false, ch === n.channel));
          node.appendChild(sel);
          node.title = 'Waveform: drag its \u25cf output onto a node input';
        } else if (n.kind === 'filter') {
          const inR = this.resultOf(g.inputNode(n, 0));
          const sum = summarize(n, inR && inR.channel, g.extraLinks(n).length);
          node.appendChild(el('div', 'ng-sum', sum));
          node.title = `${filter ? filter.name : n.filter}: ${sum}\nClick to edit.`;
        } else {
          node.appendChild(el('div', 'ng-sum', this.output.name || 'New channel'));
          node.title = 'Output: the new channel';
        }

        const spark = el('canvas', 'ng-spark');
        node.appendChild(spark);
        if (r && r.channel) drawSpark(spark, r.channel, range, n.kind === 'filter' ? st.colour : this.nodeColour(n));
        else drawSpark(spark, null, null, '');
        const err = el('div', 'ng-err', r && r.error ? r.error : '');
        node.appendChild(err);
        if (r && r.error) node.classList.add(r.upstream ? 'upstream-error' : 'has-error');

        const inputs = g.inputCount(n);
        for (let p = 0; p < inputs; p++) {
          const port = el('span', 'ng-port in');
          port.dataset.node = n.id;
          port.dataset.port = p;
          port.style.top = `${PORT_Y0 + p * PORT_DY - 6}px`;
          if (g.linkAt(n.id, p)) port.classList.add('connected');
          port.title = p === 0 ? 'Input' : 'Combine with';
          node.appendChild(port);
          if (p > 0) {
            const lab = el('span', 'ng-port-label', '+');
            lab.style.top = `${PORT_Y0 + p * PORT_DY - 7}px`;
            node.appendChild(lab);
          }
        }
        if (n.kind !== 'output') {
          const port = el('span', 'ng-port out');
          port.dataset.node = n.id;
          port.style.top = `${PORT_Y0 - 6}px`;
          port.title = 'Output: drag onto a node input';
          if (g.links.some(l => l.from === n.id)) port.classList.add('connected');
          node.appendChild(port);
        }
        node.style.minHeight = `${PORT_Y0 + (inputs - 1) * PORT_DY + 16}px`;
        this.world.appendChild(node);
      }
    }

    renderLinks() {
      this.linksG.textContent = '';
      this.graph.links.forEach((l, i) => {
        const a = this.graph.node(l.from), b = this.graph.node(l.to);
        if (!a || !b) return;
        const d = this.curve(this.outPos(a), this.inPos(b, l.port));
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('class', `ng-link${this.sel && this.sel.link === l ? ' selected' : ''}`);
        path.setAttribute('stroke', this.nodeColour(a));
        const hit = document.createElementNS(SVG_NS, 'path');
        hit.setAttribute('d', d);
        hit.setAttribute('class', 'ng-link-hit');
        hit.dataset.link = i;
        this.linksG.append(path, hit);
      });
    }

    // The chain feeding the output as coloured chips: waveform → stage 1 → stage 2 → output.
    renderChain() {
      const g = this.graph, out = g.output;
      this.chainEl.textContent = '';
      this.chainEl.appendChild(el('span', 'lbl', 'Chain'));
      const seq = [];
      const seen = new Set();
      let n = out && g.inputNode(out, 0);
      while (n && !seen.has(n.id)) {
        seen.add(n.id);
        seq.unshift(n);
        n = n.kind === 'filter' ? g.inputNode(n, 0) : null;
      }
      if (!seq.length) {
        this.chainEl.appendChild(el('span', 'ng-chain-empty', 'Nothing is connected to the Output.'));
        return;
      }
      const label = node => {
        if (node.kind === 'source') return node.channel ? node.channel.labelStr : (node.missingLabel || '?');
        const inR = this.resultOf(g.inputNode(node, 0));
        let s = `${styleOf(node).short} ${summarize(node, inR && inR.channel, g.extraLinks(node).length)}`;
        if (node.filter === 'FilterCombine') {
          const names = g.extraLinks(node).map(l => {
            const from = g.node(l.from);
            return from.kind === 'source' ? (from.channel ? from.channel.labelStr : '?') : `${styleOf(from).short} branch`;
          });
          if (names.length) s += ` with ${names.join(', ')}`;
        }
        return s;
      };
      for (const node of [...seq, out]) {
        if (node !== seq[0]) this.chainEl.appendChild(el('span', 'ng-arrow', '\u2192'));
        const chip = el('span', 'ng-chip');
        chip.style.setProperty('--c', node.kind === 'filter' ? styleOf(node).colour : (node.kind === 'source' ? SOURCE_COLOUR : OUTPUT_COLOUR));
        const glyph = el('b', null, styleOf(node).glyph);
        if (node.kind !== 'filter') glyph.style.color = this.nodeColour(node);
        const text = node.kind === 'output' ? (this.output.name || 'Output') : label(node);
        chip.append(glyph, el('span', null, text));
        chip.title = text;
        this.chainEl.appendChild(chip);
      }
    }

    // ---------------------------------------------------------------- evaluation
    changed() {
      this.render();
      clearTimeout(this.evalTimer);
      this.evalTimer = setTimeout(() => this.evaluateNow(), 120);
    }
    evaluateNow() {
      clearTimeout(this.evalTimer);
      const ev = evaluate(this.graph, this.opts.env ? this.opts.env() : {});
      ev.range = timeRange([...ev.results.values()].map(r => r.channel).filter(Boolean));
      this.eval = ev;
      this.render();
      if (this.opts.onEvaluated) this.opts.onEvaluated(ev);
      return ev;
    }

    // ---------------------------------------------------------------- editing
    select(sel) {
      this.sel = sel;
      this.render();
    }
    flash(text) {
      this.toast.textContent = text;
      this.toast.hidden = false;
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => { this.toast.hidden = true; }, 2500);
    }
    connect(fromId, toId, port) {
      if (!this.graph.connect(fromId, toId, port)) {
        this.flash('That connection would make a loop.');
        return false;
      }
      return true;
    }
    // Removing a filter joins its input to whatever it fed, so the rest of the chain stays connected.
    removeNode(id) {
      const g = this.graph, n = g.node(id);
      if (!n || n.kind === 'output') return;
      const inLink = g.linkAt(id, 0);
      const outs = g.links.filter(l => l.from === id).map(l => ({ ...l }));
      g.removeNode(id);
      if (inLink && n.kind === 'filter') for (const o of outs) g.connect(inLink.from, o.to, o.port);
      if (this.sel && this.sel.node === id) this.sel = null;
      this.changed();
    }
    deleteSelection() {
      if (!this.sel) return;
      if (this.sel.link) { this.graph.disconnect(this.sel.link); this.sel = null; this.changed(); }
      else if (this.sel.node) this.removeNode(this.sel.node);
    }
    visibleCentre() {
      const r = this.canvas.getBoundingClientRect();
      return { x: (r.width / 2 - this.pan.x) / this.zoom - NODE_W / 2, y: (r.height / 2 - this.pan.y) / this.zoom - 50 };
    }
    // Moves nodes at or right of x further right, to make room for an inserted node.
    makeRoom(x, dx) {
      for (const n of this.graph.nodes) if (n.x >= x - 1) n.x += dx;
    }
    // Adds a filter node, inserted into the selected connection, after the selected node, or before the output.
    addFilter(filterId, at = null, link = null) {
      const g = this.graph;
      const node = g.addNode({ kind: 'filter', filter: filterId });
      if (!link && !at && this.sel) {
        if (this.sel.link) link = this.sel.link;
        else if (this.sel.node) {
          const from = g.links.filter(l => l.from === this.sel.node);
          link = from.find(l => g.node(l.to).kind === 'output') || from[0] || null;
          if (!link && g.node(this.sel.node).kind !== 'output') {
            const s = g.node(this.sel.node);
            node.x = s.x + COL_W; node.y = s.y;
            g.connect(s.id, node.id, 0);
          }
        }
      }
      if (!link && !at && !this.sel && g.output && g.linkAt(g.output.id, 0)) link = g.linkAt(g.output.id, 0);
      if (link) {
        const a = g.node(link.from), b = g.node(link.to);
        if (b.x - a.x < 2 * COL_W) this.makeRoom(b.x, COL_W);
        node.x = a.x + COL_W;
        node.y = a.y;
        g.links = g.links.filter(l => l !== link);
        g.connect(a.id, node.id, 0);
        g.connect(node.id, b.id, link.port);
      } else if (at) {
        node.x = at.x; node.y = at.y;
      } else if (!g.linkAt(node.id, 0)) {
        const c = this.visibleCentre();
        node.x = c.x; node.y = c.y;
      }
      this.sel = { node: node.id };
      this.changed();
      if (this.graph.nodes.some(n => !this.inView(n))) this.fit();
      this.opts.onOpen(node, true);
      return node;
    }
    // Existing waveform node for a channel, or a new one near `near`.
    sourceNodeFor(ch, near) {
      const g = this.graph;
      const existing = g.nodes.find(n => n.kind === 'source' && n.channel === ch);
      if (existing) return existing;
      const n = g.addNode({ kind: 'source', channel: ch });
      if (near) {
        n.x = near.x; n.y = near.y;
        while (g.nodes.some(o => o !== n && Math.abs(o.x - n.x) < NODE_W && Math.abs(o.y - n.y) < 90)) n.y += 100;
      }
      return n;
    }
    // Keeps a Combine node's waveform inputs in step with the channels ticked in its dialog; other inputs are kept.
    syncCombineSources(node, channelIds) {
      const g = this.graph;
      const want = new Set(channelIds);
      const unlinked = [];
      for (const l of g.extraLinks(node)) {
        const from = g.node(l.from);
        if (from.kind === 'source' && from.channel && !want.has(from.channel.id)) {
          g.links = g.links.filter(x => x !== l);
          unlinked.push(from);
        } else if (from.kind === 'source' && from.channel) want.delete(from.channel.id);
      }
      g.normalize(node);
      // Waveform nodes left unconnected by unticking them are removed.
      for (const n of unlinked) if (!g.links.some(l => l.from === n.id)) g.removeNode(n.id);
      for (const id of want) {
        const c = this.channels.find(x => x.ch.id === id);
        if (!c) continue;
        const port = g.extraLinks(node).length + 1;
        const src = this.sourceNodeFor(c.ch, { x: node.x - COL_W, y: node.y + port * 100 });
        g.connect(src.id, node.id, port);
      }
    }
    // Columns by stage, keeping the current vertical order within each column.
    layout() {
      const g = this.graph, stages = g.stages();
      const maxStage = Math.max(1, ...g.nodes.filter(n => n.kind !== 'output').map(n => stages.get(n.id) || 0));
      const cols = new Map();
      for (const n of g.nodes) {
        const c = n.kind === 'output' ? maxStage + 1 : stages.get(n.id) || 0;
        if (!cols.has(c)) cols.set(c, []);
        cols.get(c).push(n);
      }
      for (const [c, list] of cols) {
        list.sort((a, b) => a.y - b.y);
        list.forEach((n, i) => { n.x = 24 + c * COL_W; n.y = 24 + i * 112; });
      }
      const out = g.output, src = g.primarySource();
      if (out && src) out.y = src.y;
      this.changed();
      this.fit();
    }

    // ---------------------------------------------------------------- pointer interaction
    pointerDown(e) {
      if (e.button !== 0) return;
      const t = e.target;
      if (t.closest('select, input, button')) return;
      const inCanvas = t.closest('.ng-canvas');
      if (inCanvas) this.canvas.focus({ preventScroll: true });
      const wave = t.closest('.ng-wave');
      const chip = t.closest('.ng-fchip');
      const port = t.closest('.ng-port');
      const nodeEl = t.closest('.ng-node');
      const hit = t.closest('.ng-link-hit');
      let drag = null;
      if (wave) {
        const r = wave.getBoundingClientRect();
        drag = { type: 'link', channel: +wave.dataset.ch, start: this.toWorld(r.right - 10, r.top + r.height / 2) };
      } else if (chip) {
        drag = { type: 'chip', filter: chip.dataset.filter };
      } else if (port && port.classList.contains('out')) {
        const n = this.graph.node(+port.dataset.node);
        drag = { type: 'link', from: n.id, start: this.outPos(n) };
      } else if (port && port.classList.contains('in') && this.graph.linkAt(+port.dataset.node, +port.dataset.port)) {
        // Pick up the connection from the input, to move it to another input or drop it to disconnect.
        const l = this.graph.linkAt(+port.dataset.node, +port.dataset.port);
        this.graph.disconnect(l);
        const n = this.graph.node(l.from);
        drag = { type: 'link', from: n.id, start: this.outPos(n), detached: true };
        this.render();
      } else if (nodeEl) {
        const n = this.graph.node(+nodeEl.dataset.id);
        const w = this.toWorld(e.clientX, e.clientY);
        drag = { type: 'node', id: n.id, el: nodeEl, ox: n.x - w.x, oy: n.y - w.y };
      } else if (hit) {
        this.select({ link: this.graph.links[+hit.dataset.link] });
        return;
      } else if (inCanvas) {
        drag = { type: 'pan', px: this.pan.x, py: this.pan.y };
        this.canvas.classList.add('panning');
      }
      if (!drag) return;
      drag.x0 = e.clientX;
      drag.y0 = e.clientY;
      drag.moved = false;
      this.drag = drag;
      this.root.setPointerCapture(e.pointerId);
      e.preventDefault();
    }

    pointerMove(e) {
      const d = this.drag;
      if (!d) return;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 4) d.moved = true;
      if (!d.moved) return;
      if (d.type === 'node') {
        const n = this.graph.node(d.id), w = this.toWorld(e.clientX, e.clientY);
        n.x = Math.round(w.x + d.ox);
        n.y = Math.round(w.y + d.oy);
        d.el.style.left = `${n.x}px`;
        d.el.style.top = `${n.y}px`;
        this.renderLinks();
      } else if (d.type === 'pan') {
        this.pan.x = d.px + e.clientX - d.x0;
        this.pan.y = d.py + e.clientY - d.y0;
        this.applyPan();
      } else if (d.type === 'link') {
        const w = this.toWorld(e.clientX, e.clientY);
        const target = this.dropTarget(e.clientX, e.clientY, d);
        this.temp.setAttribute('d', this.curve(d.start, target ? this.inPos(this.graph.node(target.node), target.port) : w));
        this.highlight(target);
      } else if (d.type === 'chip') {
        this.canvas.classList.toggle('chip-over', !!document.elementFromPoint(e.clientX, e.clientY)?.closest('.ng-canvas'));
      }
    }

    highlight(target) {
      this.root.querySelectorAll('.ng-target').forEach(p => p.classList.remove('ng-target'));
      if (!target) return;
      const p = this.world.querySelector(`.ng-port.in[data-node="${target.node}"][data-port="${target.port}"]`);
      if (p) p.classList.add('ng-target');
    }

    // Input port under the pointer; dropping on a node's body picks its first free input.
    dropTarget(x, y, d) {
      const hitEl = document.elementFromPoint(x, y);
      if (!hitEl) return null;
      const port = hitEl.closest('.ng-port.in');
      let target = null;
      if (port) target = { node: +port.dataset.node, port: +port.dataset.port };
      else {
        const nodeEl = hitEl.closest('.ng-node');
        if (!nodeEl) return null;
        const n = this.graph.node(+nodeEl.dataset.id);
        if (n.kind === 'source') return null;
        let p = 0;
        if (n.kind === 'filter' && n.filter === 'FilterCombine' && this.graph.linkAt(n.id, 0)) p = this.graph.inputCount(n) - 1;
        target = { node: n.id, port: p };
      }
      if (d.from === target.node) return null;
      return target;
    }

    pointerUp(e) {
      const d = this.drag;
      if (!d) return;
      this.endDrag();
      const g = this.graph;
      if (d.type === 'node') {
        if (!d.moved) {
          this.select({ node: d.id });
          const n = g.node(d.id);
          if (n && n.kind === 'filter') this.opts.onOpen(n);
        }
      } else if (d.type === 'pan') {
        if (!d.moved) this.select(null);
      } else if (d.type === 'link') {
        const target = d.moved ? this.dropTarget(e.clientX, e.clientY, d) : null;
        const ch = d.channel != null ? this.channels.find(c => c.ch.id === d.channel) : null;
        if (target) {
          const to = g.node(target.node);
          const from = ch ? this.sourceNodeFor(ch.ch, { x: to.x - COL_W, y: to.y + target.port * PORT_DY }) : g.node(d.from);
          this.connect(from.id, to.id, target.port);
          this.changed();
        } else if (ch) {
          const overCanvas = document.elementFromPoint(e.clientX, e.clientY)?.closest('.ng-canvas');
          const at = d.moved && overCanvas ? this.toWorld(e.clientX, e.clientY) : this.visibleCentre();
          const n = g.addNode({ kind: 'source', channel: ch.ch, x: Math.round(at.x), y: Math.round(at.y) });
          this.sel = { node: n.id };
          this.changed();
        } else if (d.detached) this.changed();
      } else if (d.type === 'chip') {
        const over = document.elementFromPoint(e.clientX, e.clientY);
        if (!d.moved) this.addFilter(d.filter);
        else if (over && over.closest('.ng-canvas')) {
          const hit = over.closest('.ng-link-hit');
          const w = this.toWorld(e.clientX, e.clientY);
          if (hit) this.addFilter(d.filter, null, g.links[+hit.dataset.link]);
          else this.addFilter(d.filter, { x: Math.round(w.x - NODE_W / 2), y: Math.round(w.y - 20) });
        }
      }
    }

    endDrag() {
      this.drag = null;
      this.temp.setAttribute('d', '');
      this.highlight(null);
      this.canvas.classList.remove('panning', 'chip-over');
    }

    click(e) {
      const del = e.target.closest('.ng-node-del');
      if (del) { this.removeNode(+del.dataset.node); return; }
      const act = e.target.closest('.ng-tools button');
      if (act && act.dataset.act === 'layout') this.layout();
      else if (act && act.dataset.act === 'fit') this.fit();
      else if (act && act.dataset.act === 'delete') {
        if (!this.sel) this.flash('Select a node or connection first.');
        else if (this.sel.node && this.graph.node(this.sel.node).kind === 'output') this.flash('The Output node cannot be deleted.');
        else this.deleteSelection();
      }
    }
  }

  F.nodeGraph = {
    Graph, NodeEditor, evaluate, detachResult, defaultGraph, toJSON, fromJSON, summarize, styleOf, FILTER_STYLES
  };
})(window.Fuse = window.Fuse || {});
