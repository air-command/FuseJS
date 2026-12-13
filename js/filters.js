// Filters applied to cloned channels: ports of CFilterAverage and CFilterUnitConversion, plus Derivative, Integral, Combine and Time Stretch.
// Each filter: { id, name, description, defaults(), apply(channel, options, viewportHeight) } - apply throws on error.
'use strict';
(function (F) {
  const { DataType } = F;

  function setFilterProperty(ch, str) { ch.properties.setOrAdd('filter', str, DataType.String); }

  const FilterAverage = {
    id: 'FilterAverage',
    name: 'Moving Window Average',
    description: 'Averages the data using a moving window average.',
    defaults() { return { windowSize: 5 }; },
    apply(ch, opts) {
      const w = Math.trunc(opts.windowSize);
      if (!(w > 1)) throw new Error('The window size must be greater than 1.');
      if (ch.isString) throw new Error('The moving average filter cannot be applied to string data.');
      const src = ch.data, n = src.length, half = Math.floor(w / 2);
      // Prefix sums make this O(n) regardless of window size; NaN gaps are excluded from the average.
      const sum = new Float64Array(n + 1), cnt = new Uint32Array(n + 1);
      for (let i = 0; i < n; i++) {
        const v = src[i], ok = v === v;
        sum[i + 1] = sum[i] + (ok ? v : 0);
        cnt[i + 1] = cnt[i] + (ok ? 1 : 0);
      }
      const out = new Float64Array(n);
      const isInt = ch.type === DataType.Integer;
      for (let i = 0; i < n; i++) {
        const s = Math.max(0, i - half), e = Math.min(n - 1, i + half) + 1;
        const c = cnt[e] - cnt[s];
        const avg = c ? (sum[e] - sum[s]) / c : NaN;
        out[i] = isInt ? Math.trunc(avg) : avg;
      }
      ch.setNumericData(out, ch.type);
      ch.calculateMaxMin();
      setFilterProperty(ch, `Average - ${w}`);
    }
  };

  // Exact or standard conversion constants.
  const FT = 0.3048, IN = 0.0254, MI = 1609.344, NMI = 1852, LB = 0.45359237, OZ = LB / 16;
  const G0 = 9.80665, LBF = LB * G0, PSI = LBF / (IN * IN), ATM = 101325, KNOT = NMI / 3600;

  // Converted value = value * factor + offset. Each group is shown as a "Type" in the clone dialog.
  const pair = (a, ua, b, ub, k) => [
    { name: `${a} to ${b}`, factor: k, units: ub },
    { name: `${b} to ${a}`, factor: 1 / k, units: ua }
  ];
  const UNIT_GROUPS = [
    { name: 'Length / Altitude', presets: [
      ...pair('Feet', 'ft', 'Meters', 'm', FT),
      ...pair('Meters', 'm', 'Kilometers', 'km', 1e-3),
      ...pair('Feet', 'ft', 'Kilometers', 'km', FT / 1000),
      ...pair('Miles', 'mi', 'Kilometers', 'km', MI / 1000),
      ...pair('Feet', 'ft', 'Miles', 'mi', FT / MI),
      ...pair('Nautical miles', 'nmi', 'Kilometers', 'km', NMI / 1000),
      ...pair('Inches', 'in', 'Millimeters', 'mm', IN * 1000),
      ...pair('Inches', 'in', 'Centimeters', 'cm', IN * 100)
    ] },
    { name: 'Mass / Weight', presets: [
      ...pair('Kilograms', 'kg', 'Grams', 'g', 1000),
      ...pair('Kilograms', 'kg', 'Pounds', 'lb', 1 / LB),
      ...pair('Grams', 'g', 'Ounces', 'oz', 1 / (OZ * 1000)),
      ...pair('Pounds', 'lb', 'Ounces', 'oz', 16)
    ] },
    { name: 'Force / Thrust', presets: [
      ...pair('Newtons', 'N', 'Pounds-force', 'lbf', 1 / LBF),
      ...pair('Newtons', 'N', 'Kilograms-force', 'kgf', 1 / G0),
      ...pair('Newtons', 'N', 'Kilonewtons', 'kN', 1e-3),
      ...pair('Newtons', 'N', 'Grams-force', 'gf', 1000 / G0)
    ] },
    { name: 'Speed / Velocity', presets: [
      ...pair('Meters/second', 'm/s', 'Feet/second', 'ft/s', 1 / FT),
      ...pair('Meters/second', 'm/s', 'Kilometers/hour', 'km/h', 3.6),
      ...pair('Meters/second', 'm/s', 'Miles/hour', 'mph', 3600 / MI),
      ...pair('Meters/second', 'm/s', 'Knots', 'kn', 1 / KNOT),
      ...pair('Feet/second', 'ft/s', 'Miles/hour', 'mph', FT * 3600 / MI),
      ...pair('Kilometers/hour', 'km/h', 'Miles/hour', 'mph', 1000 / MI)
    ] },
    { name: 'Acceleration', presets: [
      ...pair('Meters/second\u00b2', 'm/s\u00b2', 'Standard gravity', 'g', 1 / G0),
      ...pair('Feet/second\u00b2', 'ft/s\u00b2', 'Standard gravity', 'g', FT / G0),
      ...pair('Meters/second\u00b2', 'm/s\u00b2', 'Feet/second\u00b2', 'ft/s\u00b2', 1 / FT)
    ] },
    { name: 'Pressure', presets: [
      ...pair('Kilopascals', 'kPa', 'PSI', 'psi', 1000 / PSI),
      ...pair('Pascals', 'Pa', 'Kilopascals', 'kPa', 1e-3),
      ...pair('Pascals', 'Pa', 'Hectopascals (mbar)', 'hPa', 1e-2),
      ...pair('Bar', 'bar', 'PSI', 'psi', 1e5 / PSI),
      ...pair('Megapascals', 'MPa', 'PSI', 'psi', 1e6 / PSI),
      ...pair('Atmospheres', 'atm', 'Kilopascals', 'kPa', ATM / 1000),
      ...pair('Hectopascals (mbar)', 'hPa', 'Inches of mercury', 'inHg', 1 / 33.8638866667)
    ] },
    { name: 'Temperature', presets: [
      { name: 'Celsius to Fahrenheit', factor: 1.8, offset: 32, units: '\u00b0F' },
      { name: 'Fahrenheit to Celsius', factor: 1 / 1.8, offset: -32 / 1.8, units: '\u00b0C' },
      { name: 'Celsius to Kelvin', factor: 1, offset: 273.15, units: 'K' },
      { name: 'Kelvin to Celsius', factor: 1, offset: -273.15, units: '\u00b0C' },
      { name: 'Fahrenheit to Kelvin', factor: 1 / 1.8, offset: 273.15 - 32 / 1.8, units: 'K' },
      { name: 'Kelvin to Fahrenheit', factor: 1.8, offset: 32 - 273.15 * 1.8, units: '\u00b0F' }
    ] },
    { name: 'Impulse', presets: [
      ...pair('Newton-seconds', 'N\u00b7s', 'Pound-force-seconds', 'lbf\u00b7s', 1 / LBF)
    ] },
    { name: 'Time', presets: [
      ...pair('Seconds', 's', 'Minutes', 'minutes', 1 / 60),
      ...pair('Seconds', 's', 'Milliseconds', 'ms', 1000),
      ...pair('Minutes', 'minutes', 'Hours', 'hours', 1 / 60)
    ] },
    { name: 'Other', presets: [
      { name: 'Invert waveform', factor: -1.0, units: '' },
      { name: 'Custom (enter factor and offset)', factor: 1.0, units: '', custom: true }
    ] }
  ];
  for (const g of UNIT_GROUPS) for (const p of g.presets) p.offset = p.offset || 0;

  const FilterUnitConversion = {
    id: 'FilterUnitConversion',
    name: 'Unit Conversion',
    description: 'Changes data channel into different units. Feet to meters for example. New value = value \u00d7 factor + offset.',
    groups: UNIT_GROUPS,
    defaults() {
      const p = UNIT_GROUPS[0].presets[0];
      return { group: 0, preset: 0, factor: p.factor, offset: p.offset, units: p.units };
    },
    apply(ch, opts, viewportHeight) {
      const k = Number(opts.factor), b = Number(opts.offset || 0);
      if (!Number.isFinite(k)) throw new Error('The conversion factor must be a number.');
      if (!Number.isFinite(b)) throw new Error('The conversion offset must be a number.');
      if (ch.isString) throw new Error('Unit conversion cannot be applied to string data.');
      const d = ch.data.slice();
      const isInt = ch.type === DataType.Integer;
      for (let i = 0; i < d.length; i++) {
        const v = d[i] * k + b;
        d[i] = isInt ? Math.trunc(v) : v;
      }
      ch.setNumericData(d, ch.type);
      ch.calculateMaxMin();
      // Keep the source's on-screen size and position, so the clone overlays it with a rescaled axis.
      if (k) {
        ch.vertScale = Math.max(F.MIN_SCALE, ch.vertScale * Math.abs(k));
        ch.zero = ch.zero * k + b;
      } else if (viewportHeight) ch.autoScaleData(viewportHeight);
      if (opts.units) { ch.units = opts.units; ch.properties.set('units', opts.units); }
      setFilterProperty(ch, `Units Conversion - ${k.toFixed(6)}` + (b ? ` + ${b.toFixed(6)}` : ''));
    }
  };

  // ------------------------------------------------------------------ calculus filters
  // Both work on the data set's real sample times (ms, converted to seconds) so irregular sampling is handled.
  function sampleTimesFor(ch, name) {
    if (ch.isString) throw new Error(`The ${name} filter cannot be applied to string data.`);
    const ds = ch.parent;
    if (!ds || ds.sampleTimes.length < ch.data.length) throw new Error('The channel has no sample times.');
    if (!ds.monotonic) throw new Error('The sample times of this data set are not in increasing order.');
    return ds.sampleTimes;
  }

  // Integer channels become Double; display zero is reset as the old offset no longer applies.
  // The units change, so the source precision no longer applies; the scale adds decimals itself when needed.
  function finishCalculus(ch, out, units, viewportHeight, filterStr) {
    ch.setNumericData(out, DataType.Double);
    ch.zero = 0;
    ch.decimal = 0;
    ch.calculateMaxMin();
    if (viewportHeight) ch.autoScaleData(viewportHeight);
    ch.units = units;
    ch.properties.set('units', units);
    setFilterProperty(ch, filterStr);
  }

  // Default units for d/dt and ∫dt, simplifying common cases: m -> m/s -> m/s² -> m/s³ and back.
  const POW = ['', '', '\u00b2', '\u00b3', '\u2074'];
  function splitPerSecond(u) {
    const m = /^(.*)\/s(\u00b2|\u00b3|\^?2|\^?3)?$/.exec(u.trim());
    if (!m) return null;
    return { base: m[1], pow: !m[2] ? 1 : /2/.test(m[2]) || m[2] === '\u00b2' ? 2 : 3 };
  }
  function derivativeUnits(u) {
    if (!u) return '/s';
    const s = splitPerSecond(u);
    if (s) return `${s.base}/s${POW[s.pow + 1]}`;
    return `${u}/s`;
  }
  function integralUnits(u) {
    if (!u) return 's';
    const s = splitPerSecond(u);
    if (s) return s.pow === 1 ? (s.base || '1') : `${s.base}/s${POW[s.pow - 1]}`;
    return `${u}\u00b7s`;
  }

  // Slope of the least-squares line through each sample's neighbourhood (a Savitzky-Golay derivative).
  // A 3-sample window is a plain central difference; wider windows suppress noise. Windows shrink at the ends.
  function derivative(times, data, windowSize) {
    const n = data.length, half = windowSize >> 1, out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (data[i] !== data[i]) { out[i] = NaN; continue; }
      const lo = Math.max(0, i - half), hi = Math.min(n - 1, i + half), ti = times[i];
      let c = 0, sx = 0, sv = 0, sxx = 0, sxv = 0;
      for (let j = lo; j <= hi; j++) {
        const v = data[j];
        if (v !== v) continue;
        const x = (times[j] - ti) / 1000;
        c++; sx += x; sv += v; sxx += x * x; sxv += x * v;
      }
      const den = c * sxx - sx * sx;
      out[i] = c >= 2 && den > 0 ? (c * sxv - sx * sv) / den : NaN;
    }
    return out;
  }

  // Cumulative trapezoidal integral; NaN gaps are bridged linearly and left as gaps in the output.
  function integral(times, data, baseline, initial) {
    const n = data.length, out = new Float64Array(n);
    let acc = initial, pt = NaN, pv = NaN;
    for (let i = 0; i < n; i++) {
      const v = data[i] - baseline, t = times[i] / 1000;
      if (v !== v) { out[i] = NaN; continue; }
      if (pt === pt) acc += 0.5 * (v + pv) * (t - pt);
      out[i] = acc;
      pt = t; pv = v;
    }
    return { out, total: acc - initial };
  }

  const FilterDerivative = {
    id: 'FilterDerivative',
    name: 'Derivative (d/dt)',
    description: 'Rate of change per second, e.g. altitude \u2192 vertical velocity \u2192 acceleration. ' +
      'Uses the least-squares slope over a window of samples: 3 is a plain central difference; wider windows reduce noise.',
    defaults() { return { windowSize: 5, units: '' }; },
    apply(ch, opts, viewportHeight) {
      const w = Math.trunc(opts.windowSize);
      if (!(w >= 3)) throw new Error('The window size must be at least 3 samples.');
      const times = sampleTimesFor(ch, 'derivative');
      const out = derivative(times, ch.data, w | 1);
      finishCalculus(ch, out, (opts.units || '').trim() || derivativeUnits(ch.units), viewportHeight,
        `Derivative - window ${w | 1}`);
    }
  };

  const FilterIntegral = {
    id: 'FilterIntegral',
    name: 'Integral (\u222bdt)',
    description: 'Cumulative integral over time in seconds (trapezoidal), e.g. acceleration \u2192 velocity \u2192 altitude, or thrust \u2192 impulse. ' +
      'Subtract a baseline first to remove sensor bias, which otherwise grows into drift.',
    defaults() { return { baseline: 'none', baselineSeconds: 1, baselineValue: 0, initial: 0, units: '' }; },
    apply(ch, opts, viewportHeight) {
      const times = sampleTimesFor(ch, 'integral');
      const d = ch.data, n = d.length;
      // Baseline and initial value are entered in displayed units (raw value x conversion).
      const conv = ch.conversion || 1;
      let base = 0;
      if (opts.baseline === 'start') {
        const secs = Number(opts.baselineSeconds);
        if (!(secs > 0)) throw new Error('The baseline duration must be greater than 0 seconds.');
        let i0 = 0;
        while (i0 < n && d[i0] !== d[i0]) i0++;
        if (i0 === n) throw new Error('The channel has no valid samples.');
        const tEnd = times[i0] + secs * 1000;
        let s = 0, c = 0;
        for (let i = i0; i < n && times[i] <= tEnd; i++) if (d[i] === d[i]) { s += d[i]; c++; }
        base = s / c;
      } else if (opts.baseline === 'value') {
        base = Number(opts.baselineValue) / conv;
        if (!Number.isFinite(base)) throw new Error('The baseline value must be a number.');
      }
      const initial = Number(opts.initial || 0) / conv;
      if (!Number.isFinite(initial)) throw new Error('The initial value must be a number.');
      const { out, total } = integral(times, d, base, initial);
      const units = (opts.units || '').trim() || integralUnits(ch.units);
      finishCalculus(ch, out, units, viewportHeight,
        `Integral - total ${(total * conv).toFixed(6)} ${units}` + (base ? `, baseline ${(base * conv).toFixed(6)}` : ''));
    }
  };

  // ------------------------------------------------------------------ combine channels
  // Channels may come from data sets with different sample rates, durations and time shifts, so every channel is
  // resampled onto the cloned channel's own sample times. Values are combined as displayed: (raw - zero) x conversion.
  function displayedValue(ch, v) { return (v - ch.zero) * (ch.conversion || 1); }

  // Values of ch at the given display times (ms); NaN outside its time range. Uses a merge walk when the target
  // times are increasing, otherwise a binary search per sample.
  function resample(ch, targetTimes, method) {
    const ds = ch.parent, n = Math.min(ds ? ds.sampleTimes.length : 0, ch.data.length);
    const out = new Float64Array(targetTimes.length).fill(NaN);
    if (!n) return out;
    if (!ds.monotonic) throw new Error(`The sample times of "${ch.labelStr}" are not in increasing order.`);
    const times = ds.sampleTimes, d = ch.data, shift = ch.timeShift, t0 = times[0], t1 = times[n - 1];
    let ordered = true;
    for (let i = 1; i < targetTimes.length; i++) if (!(targetTimes[i] >= targetTimes[i - 1])) { ordered = false; break; }
    let j = 0;
    for (let k = 0; k < targetTimes.length; k++) {
      const t = targetTimes[k] - shift;
      if (!(t >= t0 && t <= t1)) continue;
      if (ordered) { while (j < n && times[j] < t) j++; } else j = F.lowerBound(times, t, n);
      let v;
      if (j === 0 || times[j] === t) v = d[j];
      else {
        const a = d[j - 1], b = d[j], ta = times[j - 1], tb = times[j];
        if (method === 'nearest') v = (t - ta <= tb - t ? (a === a ? a : b) : (b === b ? b : a));
        else if (a !== a) v = b;
        else if (b !== b) v = a;
        else v = tb > ta ? a + (b - a) * (t - ta) / (tb - ta) : b;
      }
      out[k] = displayedValue(ch, v);
    }
    return out;
  }

  // ordered: the cloned channel is the first operand and must have a value.
  const COMBINE_OPS = [
    { id: 'average', name: 'Average (mean)', short: 'Average' },
    { id: 'sum', name: 'Add (sum)', short: 'Sum' },
    { id: 'subtract', name: 'Subtract (this \u2212 others)', short: 'Difference', ordered: true },
    { id: 'multiply', name: 'Multiply (product)', short: 'Product' },
    { id: 'divide', name: 'Divide (this \u00f7 others)', short: 'Ratio', ordered: true },
    { id: 'min', name: 'Minimum', short: 'Minimum' },
    { id: 'max', name: 'Maximum', short: 'Maximum' },
    { id: 'magnitude', name: 'Magnitude \u221a(\u03a3x\u00b2), e.g. 3-axis vector', short: 'Magnitude' }
  ];

  function combineUnits(op, units) {
    const u = units.map(s => (s || '').trim());
    if (op === 'multiply') return u.filter(Boolean).join('\u00b7');
    if (op === 'divide') {
      const den = u.slice(1).filter(Boolean);
      if (den.length === 1 && den[0] === u[0]) return '';
      return den.length ? `${u[0] || '1'}/${den.length > 1 ? `(${den.join('\u00b7')})` : den[0]}` : u[0];
    }
    return u[0] || u.find(Boolean) || '';
  }

  // values[c][k]: value of channel c at sample k (channel 0 is the cloned channel when ordered).
  // missing: 'skip' combines the channels that have a value, 'gap' gives NaN, 'zero' uses 0 for missing values.
  function combine(op, values, missingMode) {
    const n = values.length ? values[0].length : 0, m = values.length, out = new Float64Array(n);
    const skipMissing = missingMode === 'skip', zeroMissing = missingMode === 'zero';
    for (let k = 0; k < n; k++) {
      let acc = NaN, cnt = 0, missing = false;
      for (let c = 0; c < m; c++) {
        let v = values[c][k];
        if (v !== v) {
          if (zeroMissing) v = 0;
          else if (!skipMissing || (c === 0 && (op === 'subtract' || op === 'divide'))) { missing = true; break; }
          else continue;
        }
        if (cnt === 0) acc = op === 'magnitude' ? v * v : v;
        else switch (op) {
          case 'average': case 'sum': acc += v; break;
          case 'subtract': acc -= v; break;
          case 'multiply': acc *= v; break;
          case 'divide': acc /= v; break;
          case 'min': if (v < acc) acc = v; break;
          case 'max': if (v > acc) acc = v; break;
          case 'magnitude': acc += v * v; break;
        }
        cnt++;
      }
      if (missing || !cnt) { out[k] = NaN; continue; }
      if (op === 'average') acc /= cnt;
      else if (op === 'magnitude') acc = Math.sqrt(acc);
      out[k] = Number.isFinite(acc) ? acc : NaN;
    }
    return out;
  }

  const FilterCombine = {
    id: 'FilterCombine',
    name: 'Combine Channels',
    description: 'Combines this channel with other channels, e.g. the average of several sensors or the difference between two. ' +
      'The result uses this channel\u2019s sample times: other channels are interpolated onto them, allowing for different ' +
      'sample rates, durations and time shifts.',
    operations: COMBINE_OPS,
    combineUnits,
    defaults() { return { operation: 'average', includeSelf: true, channelIds: [], missing: 'skip', method: 'linear', units: '', factor: 1, offset: 0 }; },
    // opts.channels: the other DataChannel objects to combine with (resolved by the caller from opts.channelIds).
    apply(ch, opts, viewportHeight) {
      const op = COMBINE_OPS.find(o => o.id === opts.operation);
      if (!op) throw new Error('Unknown operation.');
      if (ch.isString) throw new Error('String channels cannot be combined.');
      const others = (opts.channels || []).filter(c => c && c !== ch);
      if (others.some(c => c.isString)) throw new Error('String channels cannot be combined.');
      const useSelf = op.ordered || opts.includeSelf !== false;
      const inputs = useSelf ? [ch, ...others] : others;
      if (!others.length) throw new Error('Select at least one other channel to combine with.');
      const k = opts.factor == null || opts.factor === '' ? 1 : Number(opts.factor);
      const b = opts.offset == null || opts.offset === '' ? 0 : Number(opts.offset);
      if (!Number.isFinite(k)) throw new Error('The result factor must be a number.');
      if (!Number.isFinite(b)) throw new Error('The result offset must be a number.');
      const ds = ch.parent;
      if (!ds || ds.sampleTimes.length < ch.data.length) throw new Error('The channel has no sample times.');
      const n = ch.data.length, own = new Float64Array(n);
      for (let i = 0; i < n; i++) own[i] = ds.sampleTimes[i] + ch.timeShift;
      const missing = ['gap', 'zero'].includes(opts.missing) ? opts.missing : 'skip';
      // With missing values as 0, extend the timeline at this channel's sample interval to cover every input.
      const ext = missing === 'zero' ? extendTimes(own, ds.monotonic, inputs.map(channelRange)) : { before: 0, times: own };
      const targets = ext.times, pre = ext.before;
      const method = opts.method === 'nearest' ? 'nearest' : 'linear';
      const values = inputs.map(c => {
        if (c === ch || (c.parent === ds && c.timeShift === ch.timeShift)) {
          const v = new Float64Array(targets.length).fill(NaN);
          for (let i = 0; i < n && i < c.data.length; i++) v[pre + i] = displayedValue(c, c.data[i]);
          return v;
        }
        return resample(c, targets, method);
      });
      const out = combine(op.id, values, missing);
      if (!out.some(v => v === v)) throw new Error('The channels do not overlap in time, so there is nothing to combine.');
      const linear = k !== 1 || b !== 0;
      if (linear) for (let i = 0; i < out.length; i++) out[i] = out[i] * k + b;
      const units = (opts.units || '').trim() || combineUnits(op.id, inputs.map(c => c.units));
      const decimal = Math.max(...inputs.map(c => c.decimal));
      // Values are already zero-corrected and converted, so this scale (with zero 0) matches the source on screen.
      // Products and ratios are in different units, so they are auto-scaled instead, as are results with a zero factor.
      const keepScale = op.id !== 'multiply' && op.id !== 'divide' && k !== 0;
      const sourceScale = Math.max(F.MIN_SCALE, ch.vertScale * Math.abs(ch.conversion || 1));
      ch.conversion = 1;
      if (targets !== own) moveToNewDataSet(ch, targets);
      finishCalculus(ch, out, units, keepScale ? 0 : viewportHeight,
        `Combine - ${op.short} of ${inputs.map(c => (c === ch && opts.selfLabel) || c.labelStr).join(', ')}` +
        (method === 'nearest' ? ' (nearest sample)' : '') +
        (missing === 'gap' ? ' (gaps where any is missing)' : missing === 'zero' ? ' (missing values as 0)' : '') +
        (linear ? ` \u00d7 ${+k.toPrecision(10)}` + (b ? ` + ${+b.toPrecision(10)}` : '') : ''));
      // Like a unit conversion, a linear result keeps the same on-screen position and size.
      if (keepScale) { ch.vertScale = Math.max(F.MIN_SCALE, sourceScale * Math.abs(k)); ch.zero = b; }
      // Same units as the inputs, so keep their precision; the scale adds decimals itself when zoomed in.
      ch.decimal = decimal;
    }
  };

  // Displayed time range (ms) of a channel's samples, or null when it has none.
  function channelRange(c) {
    const t = c.parent ? c.parent.sampleTimes : [], n = Math.min(t.length, c.length);
    if (!n) return null;
    return [t[0] + c.timeShift, c.parent.getMaxTime() + c.timeShift];
  }

  // Adds samples before/after the given increasing times, at their average interval, to span every range.
  // The last added sample is clamped to the range end so it still falls inside that channel's data.
  function extendTimes(times, monotonic, ranges) {
    const n = times.length;
    const dt = n > 1 ? (times[n - 1] - times[0]) / (n - 1) : 0;
    if (!monotonic || !(dt > 0)) return { before: 0, times };
    let lo = times[0], hi = times[n - 1];
    for (const r of ranges) if (r) { lo = Math.min(lo, r[0]); hi = Math.max(hi, r[1]); }
    const nb = Math.ceil((times[0] - lo) / dt - 1e-9), na = Math.ceil((hi - times[n - 1]) / dt - 1e-9);
    if (!nb && !na) return { before: 0, times };
    const out = new Float64Array(nb + n + na);
    for (let k = 0; k < nb; k++) out[k] = Math.max(lo, times[0] - (nb - k) * dt);
    out.set(times, nb);
    for (let k = 1; k <= na; k++) out[nb + n - 1 + k] = Math.min(hi, times[n - 1] + k * dt);
    return { before: nb, times: out };
  }

  // A data set's channels share its sample times, so a result with a different timeline needs a data set of its own.
  function moveToNewDataSet(ch, displayTimes, suffix = 'combined') {
    const ds = ch.parent, col = ds.parent;
    if (!col || typeof col.addDataSet !== 'function') throw new Error('The channel is not in a collection.');
    const nds = col.addDataSet();
    nds.addProperty('label', `${ds.label || 'Data'} (${suffix})`, DataType.String);
    nds.setSampleTimesMs(Float64Array.from(displayTimes, t => t - ch.timeShift));
    ds.remove(ch);
    nds.addChannel(ch);
  }

  // ------------------------------------------------------------------ time stretch
  const STRETCH_MODES = [
    { id: 'factor', name: 'Factor (\u00d7)' },
    { id: 'percent', name: 'Percentage of original (%)' },
    { id: 'change', name: 'Percentage change (+/\u2212 %)' },
    { id: 'duration', name: 'New duration (s)' },
    { id: 'rate', name: 'Sample rate correction (Hz)' }
  ];

  // Displayed start/end times (ms) of the channel's samples, or null when it has none.
  function stretchRange(ch) {
    const r = channelRange(ch);
    return r && Number.isFinite(r[0]) && Number.isFinite(r[1]) ? r : null;
  }

  // Multiplier for the sample times from the options; throws if they are invalid.
  function stretchFactor(ch, opts) {
    const num = (v, what) => {
      const x = v == null || v === '' ? NaN : Number(v);
      if (!Number.isFinite(x)) throw new Error(`The ${what} must be a number.`);
      return x;
    };
    let k;
    switch (opts.mode) {
      case 'percent': k = num(opts.percent, 'percentage') / 100; break;
      case 'change': k = 1 + num(opts.change, 'percentage change') / 100; break;
      case 'duration': {
        const r = ch && stretchRange(ch);
        if (!r || !(r[1] > r[0])) throw new Error('The channel has no duration to stretch.');
        k = num(opts.duration, 'new duration') * 1000 / (r[1] - r[0]);
        break;
      }
      case 'rate': {
        const recorded = num(opts.recordedRate, 'recorded sample rate'), actual = num(opts.actualRate, 'actual sample rate');
        if (!(recorded > 0) || !(actual > 0)) throw new Error('The sample rates must be greater than 0.');
        k = recorded / actual;
        break;
      }
      default: k = num(opts.factor, 'factor');
    }
    if (!(k > 0) || !Number.isFinite(k)) throw new Error('The time stretch factor must be greater than 0.');
    return k;
  }

  // Displayed time (ms) the stretch is anchored to, which keeps its position.
  function stretchAnchor(ch, anchor) {
    if (anchor === 'zero') return 0;
    const r = stretchRange(ch);
    if (!r) return 0;
    return anchor === 'end' ? r[1] : r[0];
  }

  const FilterTimeStretch = {
    id: 'FilterTimeStretch',
    name: 'Time Stretch',
    description: 'Multiplies the sample times by a factor, stretching (factor > 1) or compressing (factor < 1) the data in time, ' +
      'e.g. to correct a logger whose clock or sample rate was wrong. The result is put in a new data set.',
    modes: STRETCH_MODES,
    factorFor: stretchFactor,
    anchorFor: stretchAnchor,
    rangeOf: stretchRange,
    defaults() {
      return { mode: 'factor', factor: 1, percent: 100, change: 0, duration: '', recordedRate: '', actualRate: '', anchor: 'zero' };
    },
    apply(ch, opts) {
      const ds = ch.parent;
      if (!ds || ds.sampleTimes.length < ch.length) throw new Error('The channel has no sample times.');
      const k = stretchFactor(ch, opts);
      const a = stretchAnchor(ch, opts.anchor);
      const n = ch.length, t = ds.sampleTimes, times = new Float64Array(n);
      for (let i = 0; i < n; i++) times[i] = a + (t[i] + ch.timeShift - a) * k;
      moveToNewDataSet(ch, times, `stretched \u00d7${+k.toPrecision(6)}`);
      const about = opts.anchor === 'start' ? ' about first sample' : opts.anchor === 'end' ? ' about last sample' : '';
      setFilterProperty(ch, `Time Stretch - \u00d7 ${+k.toPrecision(10)}${about}`);
    }
  };

  F.filters = [FilterAverage, FilterUnitConversion, FilterDerivative, FilterIntegral, FilterCombine, FilterTimeStretch];
  F.calculus = { derivative, integral, derivativeUnits, integralUnits };
  F.combine = { resample, combine, combineUnits };
  F.getFilter = id => F.filters.find(f => f.id === id);
})(window.Fuse = window.Fuse || {});
