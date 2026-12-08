// Data model: a port of CData / CDataChannel / CDataSet / CDataCollection / CDataManager.
'use strict';
(function (F) {

  const DataType = Object.freeze({ String: 0, Integer: 1, Double: 2 });

  // Default plot colours, allocated round-robin across all channels (same as CDataChannel::m_Colours).
  const PALETTE = [
    [255, 0, 0], [0, 0, 255], [0, 230, 0], [200, 200, 0], [0, 200, 200], [150, 0, 150],
    [0, 80, 0], [130, 0, 190], [0, 200, 70], [70, 200, 0], [0, 200, 30]
  ];
  let nextColourIndex = 0;
  let nextId = 1;

  const MIN_SCALE = 1e-12;

  function formatDouble(v) { return Number(v).toFixed(6); }   // mirrors CString::Format("%f")
  function formatInt(v) { return String(Math.trunc(Number(v) || 0)); }

  function strToColour(str) {
    if (!str || !String(str).trim()) {
      const col = PALETTE[nextColourIndex].slice();
      nextColourIndex = (nextColourIndex + 1) % PALETTE.length;
      return col;
    }
    const parts = String(str).split(',').map(s => parseInt(s, 10) || 0);
    return [clamp255(parts[0]), clamp255(parts[1]), clamp255(parts[2])];
  }
  function clamp255(v) { return Math.max(0, Math.min(255, v | 0)); }
  function colourToStr(c) { return `${c[0]},${c[1]},${c[2]}`; }
  function colourToCss(c) { return `rgb(${c[0]},${c[1]},${c[2]})`; }
  function colourToHex(c) { return '#' + c.map(v => v.toString(16).padStart(2, '0')).join(''); }
  function hexToColour(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0];
  }

  // ---------------------------------------------------------------- Properties
  class Property {
    constructor(name, value, type = DataType.String) {
      this.name = String(name);
      this.value = value == null ? '' : String(value);
      this.type = type;
    }
  }

  class Properties {
    constructor() { this.list = []; }
    find(name) {
      const n = name.toLowerCase();
      return this.list.find(p => p.name.toLowerCase() === n);
    }
    exists(name) { return !!this.find(name); }
    add(name, value, type = DataType.String) { this.list.push(new Property(name, value, type)); }
    get(name) { const p = this.find(name); return p ? p.value : ''; }
    // Like CProperties::Set, only updates existing properties.
    set(name, value) {
      const n = name.toLowerCase();
      for (const p of this.list) if (p.name.toLowerCase() === n) p.value = String(value);
    }
    setOrAdd(name, value, type = DataType.String) {
      if (this.exists(name)) this.set(name, value); else this.add(name, value, type);
    }
    setInt(name, v) { this.set(name, formatInt(v)); }
    setDouble(name, v) { this.set(name, formatDouble(v)); }
    getInt(name, def = 0) { const p = this.find(name); return p ? (parseInt(p.value, 10) || 0) : def; }
    getDouble(name, def = 0) { const p = this.find(name); return p ? (parseFloat(p.value) || 0) : def; }
    getString(name, def = '') { const p = this.find(name); return p ? p.value : def; }
    toJSON() { return this.list.map(p => ({ name: p.name, value: p.value, type: p.type })); }
    static fromJSON(arr) {
      const props = new Properties();
      if (Array.isArray(arr)) {
        for (const p of arr) props.add(p.name, p.value, p.type | 0);
      }
      return props;
    }
    clone() {
      const c = new Properties();
      for (const p of this.list) c.add(p.name, p.value, p.type);
      return c;
    }
  }

  // ---------------------------------------------------------------- Min/max pyramid (level of detail)
  // Each level aggregates 4 entries of the level below so a waveform of any length can be drawn in
  // O(pixels) by picking the level whose bucket size is just below the samples-per-pixel ratio.
  const PYRAMID_FACTOR = 4;
  function buildPyramid(values) {
    const levels = [];
    let srcMin = values, srcMax = values, n = values.length, bucket = 1;
    while (n > 256) {
      const m = Math.ceil(n / PYRAMID_FACTOR);
      const mn = new Float32Array(m), mx = new Float32Array(m);
      for (let j = 0, s = 0; j < m; j++, s += PYRAMID_FACTOR) {
        let lo = Infinity, hi = -Infinity;
        const e = s + PYRAMID_FACTOR < n ? s + PYRAMID_FACTOR : n;
        for (let k = s; k < e; k++) {
          const a = srcMin[k], b = srcMax[k];   // NaN comparisons are false so gaps are skipped
          if (a < lo) lo = a;
          if (b > hi) hi = b;
        }
        mn[j] = lo; mx[j] = hi;
      }
      bucket *= PYRAMID_FACTOR;
      levels.push({ bucket, min: mn, max: mx });
      srcMin = mn; srcMax = mx; n = m;
    }
    return levels;
  }

  // ---------------------------------------------------------------- CData base
  class Data {
    constructor(kind) {
      this.id = nextId++;
      this.kind = kind;
      this.parent = null;
      this.properties = new Properties();
      this.color = [0, 0, 0];
      this.vertScale = 1.0;
      this.timeShift = 0;
      this.zero = 0.0;
      this.axisOffset = 0;
      this.visible = true;
    }
    get label() { return this.properties.get('label'); }
    addProperty(name, value, type) { this.properties.add(name, value, type); }
    children() { return []; }
    channels() { return []; }
    changeTimeShift(amount) { for (const c of this.channels()) c.timeShift += amount; }
    changeScaleBy(amount) {
      for (const c of this.channels()) c.vertScale = Math.max(MIN_SCALE, c.vertScale * amount);
    }
    setScale(scale) { for (const c of this.channels()) c.vertScale = Math.max(MIN_SCALE, scale); }
    changeAxisBy(amount) { for (const c of this.channels()) c.axisOffset += amount; }
    // amount in pixels: converted to data units so the waveform follows the mouse.
    changeZeroByPixels(pixels) { for (const c of this.channels()) c.zero += pixels * c.vertScale; }
    setVisibility(v) {
      this.visible = !!v;
      for (const c of this.children()) c.setVisibility(v);
    }
    toggleVisibility() { this.setVisibility(!this.visible); }
    // Vertical scale display of the numeric channels below this item: 'on', 'off', 'mixed' or null (none).
    scaleState() {
      const chs = this.channels().filter(c => !c.isString);
      if (!chs.length) return null;
      const on = chs.filter(c => c.showScale).length;
      return on === chs.length ? 'on' : on === 0 ? 'off' : 'mixed';
    }
    setShowScale(v) { for (const c of this.channels()) c.showScale = !!v; }
    autoScaleData(viewportHeight) { for (const c of this.channels()) c.autoScaleData(viewportHeight); }
    getMaxTime() { return Math.max(0, ...this.children().map(c => c.getMaxTime())); }
    getScale() { const ch = this.channels()[0]; return ch ? ch.vertScale : this.vertScale; }
  }

  // ---------------------------------------------------------------- Data channel
  class DataChannel extends Data {
    constructor() {
      super('channel');
      this.type = DataType.Integer;
      this.data = new Float64Array(0);   // numeric data (int or double)
      this.strings = [];                 // string data (events)
      this.minValue = 0;
      this.maxValue = 0;
      this.labelStr = '';
      this.units = '';
      this.conversion = 1.0;
      this.decimal = 0;
      this.showScale = true;             // draw this channel's vertical scale
      this._pyramid = null;
    }
    channels() { return [this]; }
    setVisibility(v) { this.visible = !!v; }
    get isString() { return this.type === DataType.String; }
    get length() { return this.isString ? this.strings.length : this.data.length; }

    setNumericData(values, type = DataType.Double) {
      this.type = type;
      this.data = values instanceof Float64Array ? values : Float64Array.from(values, v => (v == null ? NaN : +v));
      this.strings = [];
      this.invalidate();
      return this.data.length;
    }
    setStringData(values) {
      this.type = DataType.String;
      this.strings = values.map(v => (v == null ? '' : String(v)));
      this.data = new Float64Array(0);
      this.invalidate();
      return this.strings.length;
    }
    invalidate() { this._pyramid = null; }
    getPyramid() {
      if (!this._pyramid) this._pyramid = buildPyramid(this.data);
      return this._pyramid;
    }

    calculateMaxMin() {
      // As in the original, the range always includes 0 so auto-scaling keeps the zero axis visible.
      let lo = 0, hi = 0;
      if (!this.isString) {
        const d = this.data;
        for (let i = 0; i < d.length; i++) {
          const v = d[i];
          if (v < lo) lo = v; else if (v > hi) hi = v;
        }
      }
      this.minValue = lo; this.maxValue = hi;
    }

    autoScaleData(viewportHeight) {
      this.calculateMaxMin();
      let diff = this.maxValue - this.minValue;
      if (!(diff > 0)) diff = 1;
      this.vertScale = diff / Math.max(1, viewportHeight);
    }

    getMaxTime() {
      const ds = this.parent;
      return ds ? ds.getMaxTime() : 0;
    }

    interpretProperties() {
      const p = this.properties;
      this.labelStr = p.getString('label');
      this.units = p.getString('units');
      this.color = strToColour(p.getString('color'));
      p.set('color', colourToStr(this.color));
      this.vertScale = Math.max(MIN_SCALE, p.getDouble('scale') || 1.0);
      this.timeShift = p.getDouble('timeshift');
      this.zero = p.getDouble('zero');
      this.axisOffset = p.getInt('axis');
      this.visible = p.getInt('visible') !== 0;
      this.conversion = p.getDouble('conversion');
      this.decimal = Math.max(0, Math.min(10, p.getInt('decimal')));
      this.showScale = !p.exists('showscale') || p.getInt('showscale') !== 0;
    }

    updateProperties() {
      const p = this.properties;
      p.set('label', this.labelStr);
      p.set('units', this.units);
      p.set('color', colourToStr(this.color));
      p.setDouble('scale', this.vertScale);
      p.set('timeshift', Number.isInteger(this.timeShift) ? String(this.timeShift) : String(+this.timeShift.toFixed(3)));
      p.setDouble('zero', this.zero);
      p.setInt('axis', this.axisOffset);
      p.setInt('visible', this.visible ? 1 : 0);
      p.setDouble('conversion', this.conversion);
      p.setInt('decimal', this.decimal);
      p.setInt('showscale', this.showScale ? 1 : 0);
    }

    addRequiredProperties() {
      const required = [
        ['label', 'Unknown', DataType.String],
        ['units', 'units', DataType.String],
        ['color', '', DataType.String],
        ['scale', '1.0', DataType.Double],
        ['timeshift', '0', DataType.Integer],
        ['zero', '0.0', DataType.Double],
        ['axis', '0', DataType.Integer],
        ['visible', '1', DataType.Integer],
        ['conversion', '1.0', DataType.Double],
        ['decimal', '0', DataType.Integer],
        ['showscale', '1', DataType.Integer]
      ];
      for (const [n, v, t] of required) {
        if (!this.properties.exists(n)) this.properties.add(n, v, t);
      }
    }

    clone() {
      const c = new DataChannel();
      c.type = this.type;
      c.data = this.data.slice();
      c.strings = this.strings.slice();
      c.properties = this.properties.clone();
      c.minValue = this.minValue; c.maxValue = this.maxValue;
      c.labelStr = this.labelStr; c.units = this.units;
      c.color = this.color.slice();
      c.vertScale = this.vertScale; c.timeShift = this.timeShift; c.zero = this.zero;
      c.axisOffset = this.axisOffset; c.visible = this.visible;
      c.conversion = this.conversion; c.decimal = this.decimal; c.showScale = this.showScale;
      return c;
    }

    // Nearest-sample measurement between two times (port of GetMeasureInfo).
    getMeasureInfo(sampleTimes, T1, T2) {
      const n = Math.min(sampleTimes.length, this.data.length);
      if (this.isString || n === 0) return null;
      const t1 = T1 - this.timeShift, t2 = T2 - this.timeShift;
      const i1 = nearestIndex(sampleTimes, t1, n), i2 = nearestIndex(sampleTimes, t2, n);
      const v1 = this.data[i1], v2 = this.data[i2];
      const dt = (sampleTimes[i2] - sampleTimes[i1]) / 1000.0;
      const slope = (i1 === i2 || dt === 0) ? 0 : (v2 - v1) / dt;
      return {
        index1: i1, index2: i2,
        time1: sampleTimes[i1] + this.timeShift, time2: sampleTimes[i2] + this.timeShift,
        value1: v1, value2: v2, slope, units: this.units
      };
    }

    toJSON() {
      this.updateProperties();
      const out = { properties: this.properties.toJSON(), type: this.type };
      if (this.isString) out.data = this.strings.slice();
      else if (this.type === DataType.Integer) out.data = Array.from(this.data, v => (Number.isNaN(v) ? null : Math.trunc(v)));
      else out.data = Array.from(this.data, v => (Number.isNaN(v) ? null : v));
      return out;
    }
  }

  // Binary search: first index with times[i] >= t (times assumed non-decreasing).
  function lowerBound(times, t, n = times.length) {
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function nearestIndex(times, t, n = times.length) {
    const i = lowerBound(times, t, n);
    if (i <= 0) return 0;
    if (i >= n) return n - 1;
    return (t - times[i - 1] <= times[i] - t) ? i - 1 : i;
  }

  // ---------------------------------------------------------------- Data set
  const MULTIPLIER_DEFAULT = 1000.0;

  class DataSet extends Data {
    constructor() {
      super('dataset');
      this.sampleTimes = new Float64Array(0);   // milliseconds
      this.monotonic = true;
      this.multiplier = MULTIPLIER_DEFAULT;
      this.channelList = [];
    }
    children() { return this.channelList; }
    channels() { return this.channelList; }

    interpretProperties() {
      this.multiplier = this.properties.getDouble('multiplier', MULTIPLIER_DEFAULT);
    }
    // times are in the units described by the multiplier (seconds by default); stored as ms.
    addSampleTimes(times) {
      const m = this.multiplier;
      const out = new Float64Array(times.length);
      for (let i = 0; i < times.length; i++) out[i] = times[i] * m;
      this.setSampleTimesMs(out);
    }
    setSampleTimesMs(times) {
      this.sampleTimes = times instanceof Float64Array ? times : Float64Array.from(times, v => +v);
      let mono = true;
      const t = this.sampleTimes;
      for (let i = 1; i < t.length; i++) if (!(t[i] >= t[i - 1])) { mono = false; break; }
      this.monotonic = mono;
      if (this.properties.exists('multiplier')) this.properties.setDouble('multiplier', 1.0);
      else this.properties.add('multiplier', formatDouble(1.0), DataType.Double);
      this.multiplier = 1.0;
    }
    addChannel(channel = new DataChannel()) {
      channel.parent = this;
      this.channelList.push(channel);
      return channel;
    }
    remove(obj) {
      const i = this.channelList.indexOf(obj);
      if (i >= 0) { this.channelList.splice(i, 1); return true; }
      return false;
    }
    getMaxTime() {
      const t = this.sampleTimes;
      if (!t.length) return 0;
      if (this.monotonic) return t[t.length - 1];
      let m = -Infinity;
      for (let i = 0; i < t.length; i++) if (t[i] > m) m = t[i];
      return m;
    }
    toJSON() {
      return {
        properties: this.properties.toJSON(),
        sampletimes: Array.from(this.sampleTimes, v => Math.round(v * 1000) / 1000),
        channels: this.channelList.map(c => c.toJSON())
      };
    }
  }

  // ---------------------------------------------------------------- Collection
  class DataCollection extends Data {
    constructor() {
      super('collection');
      this.datasets = [];
    }
    children() { return this.datasets; }
    channels() { return this.datasets.flatMap(d => d.channelList); }
    addDataSet(ds = new DataSet()) {
      ds.parent = this;
      this.datasets.push(ds);
      return ds;
    }
    remove(obj) {
      const i = this.datasets.indexOf(obj);
      if (i >= 0) { this.datasets.splice(i, 1); return true; }
      return this.datasets.some(d => d.remove(obj));
    }
    toJSON() {
      return { properties: this.properties.toJSON(), datasets: this.datasets.map(d => d.toJSON()) };
    }
  }

  // ---------------------------------------------------------------- Manager
  class DataManager {
    constructor() { this.collections = []; }
    addCollection(c = new DataCollection()) {
      c.parent = this;
      this.collections.push(c);
      return c;
    }
    remove(obj) {
      const i = this.collections.indexOf(obj);
      if (i >= 0) { this.collections.splice(i, 1); return true; }
      return this.collections.some(c => c.remove(obj));
    }
    clear() { this.collections = []; }
    get isEmpty() { return this.collections.length === 0; }
    channels() { return this.collections.flatMap(c => c.channels()); }
    getMaxTime() { return Math.max(0, ...this.collections.map(c => c.getMaxTime())); }
    totalPoints() {
      let n = 0;
      for (const ch of this.channels()) n += ch.length;
      return n;
    }

    toJSON(viewport) {
      const out = {};
      if (viewport) out.viewport = viewport;
      out.collections = this.collections.map(c => c.toJSON());
      return out;
    }

    // Port of CDataManager::ImportFromJson - replaces all current data.
    importJSON(json) {
      const types = [DataType.String, DataType.Integer, DataType.Double];
      if (!json || !Array.isArray(json.collections)) {
        throw new Error('The file does not contain any Fuse collections.');
      }
      this.clear();
      for (const cj of json.collections) {
        const col = this.addCollection();
        col.properties = Properties.fromJSON(cj.properties);
        for (const dj of (Array.isArray(cj.datasets) ? cj.datasets : [])) {
          const ds = col.addDataSet();
          ds.properties = Properties.fromJSON(dj.properties);
          ds.interpretProperties();
          if (Array.isArray(dj.sampletimes)) ds.setSampleTimesMs(dj.sampletimes.map(v => (v == null ? NaN : +v)));
          for (const chj of (Array.isArray(dj.channels) ? dj.channels : [])) {
            const ch = ds.addChannel();
            ch.properties = Properties.fromJSON(chj.properties);
            if (chj.type != null && Array.isArray(chj.data)) {
              const t = types[chj.type | 0] ?? DataType.Double;
              if (t === DataType.String) ch.setStringData(chj.data);
              else ch.setNumericData(chj.data, t);
            }
            ch.addRequiredProperties();
            ch.interpretProperties();
            ch.calculateMaxMin();
          }
        }
      }
    }
  }

  F.DataType = DataType;
  F.Properties = Properties;
  F.DataChannel = DataChannel;
  F.DataSet = DataSet;
  F.DataCollection = DataCollection;
  F.DataManager = DataManager;
  F.lowerBound = lowerBound;
  F.nearestIndex = nearestIndex;
  F.MIN_SCALE = MIN_SCALE;
  F.colour = { strToColour, colourToStr, colourToCss, colourToHex, hexToColour, PALETTE };
  F.format = { formatDouble, formatInt };
})(window.Fuse = window.Fuse || {});
