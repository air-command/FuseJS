// Signal generator engine (no DOM): waveform, noise and data layers with amplitude envelopes, combined in order
// into one signal on a sample timeline. Used by the Signal Generator dialog (js/siggen.js).
//
// Config shape:
//   { name, units, color, timing: { source: 'custom' | 'channel', channel: ref, rate, duration, start },
//     layers: [{ type, enabled, op, start, end, params: {...}, envelope: { enabled, interp, repeat, points: [{x, y}] } }],
//     output: { normalize, gain, offset, clipMin, clipMax, quantize } }
// Times are in seconds as displayed (after time shift). Layer times (phase, delays) are relative to the layer start.
'use strict';
(function (F) {
  const TAU = 2 * Math.PI;
  const MAX_SAMPLES = 20000000;
  const MAX_HARMONICS = 1000;

  const frac = x => x - Math.floor(x);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const num = v => (v === '' || v == null || v === false ? NaN : Number(v));
  const smoothstep = s => s * s * (3 - 2 * s);

  // ------------------------------------------------------------------ random numbers (seeded, reproducible)
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gaussianFrom(rnd) {
    let spare = NaN;
    return () => {
      if (spare === spare) { const s = spare; spare = NaN; return s; }
      let u, v, s;
      do { u = rnd() * 2 - 1; v = rnd() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
      const m = Math.sqrt(-2 * Math.log(s) / s);
      spare = v * m;
      return u * m;
    };
  }
  const randomSeed = () => 1 + Math.floor(Math.random() * 999999);

  // ------------------------------------------------------------------ basic shapes (x in cycles)
  // Every shape is 0 and rising at x = 0 (like sine), except square which starts high.
  function triWave(x, s) {
    if (s <= 0) return 1 - 2 * frac(x + 0.5);
    if (s >= 1) return 2 * frac(x + 0.5) - 1;
    const u = frac(x + s / 2);
    return u < s ? -1 + 2 * u / s : 1 - 2 * (u - s) / (1 - s);
  }
  // PolyBLEP residual: removes most of the aliasing of a hard step. t: phase 0..1, dt: phase step per sample.
  function polyBlep(t, dt) {
    if (t < dt) { t /= dt; return t + t - t * t - 1; }
    if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
    return 0;
  }
  function shapeAt(shape, x) {
    switch (shape) {
      case 'square': return frac(x) < 0.5 ? 1 : -1;
      case 'triangle': return triWave(x, 0.5);
      case 'sawtooth': return 2 * frac(x + 0.5) - 1;
      default: return Math.sin(TAU * x);
    }
  }
  const sinc = x => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));

  // ------------------------------------------------------------------ expression layer (safe parser, no eval)
  const EXPR_FUNCS = {
    sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, exp: Math.exp, log: Math.log, ln: Math.log, log10: Math.log10,
    log2: Math.log2, sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, sign: Math.sign, floor: Math.floor, ceil: Math.ceil,
    round: Math.round, trunc: Math.trunc, min: Math.min, max: Math.max, pow: Math.pow, hypot: Math.hypot,
    clamp: (x, a, b) => clamp(x, a, b), frac, mod: (a, b) => a - b * Math.floor(a / b),
    step: x => (x >= 0 ? 1 : 0), rect: x => (Math.abs(x) < 0.5 ? 1 : 0), tri: x => Math.max(0, 1 - Math.abs(x)), sinc,
    square: (x, d = 0.5) => (frac(x) < d ? 1 : -1), saw: x => 2 * frac(x + 0.5) - 1, triangle: x => triWave(x, 0.5),
    'if': (c, a, b) => (c ? a : b)
  };
  const EXPR_CONSTS = { pi: Math.PI, e: Math.E, tau: TAU };
  const EXPR_VARS = ['t', 'T', 'x', 'n', 'fs', 'dt'];

  function compileExpression(src) {
    const text = String(src || '');
    const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(<=|>=|==|!=|&&|\|\||[-+*/^%(),<>!?:]))/y;
    const toks = [];
    let pos = 0;
    while (pos < text.length) {
      if (/^\s*$/.test(text.slice(pos))) break;
      re.lastIndex = pos;
      const m = re.exec(text);
      if (!m) throw new Error(`Unexpected character "${text.slice(pos).trim()[0]}" at position ${pos + 1}.`);
      toks.push(m[1] != null ? { k: 'num', v: parseFloat(m[1]) } : m[2] != null ? { k: 'id', v: m[2] } : { k: 'op', v: m[3] });
      pos = re.lastIndex;
    }
    if (!toks.length) throw new Error('The expression is empty.');
    let i = 0;
    const peek = v => toks[i] && toks[i].k === 'op' && toks[i].v === v;
    const expect = v => { if (!peek(v)) throw new Error(`Expected "${v}"${toks[i] ? ` before "${toks[i].v}"` : ' at the end'}.`); i++; };
    const bin = (a, b, f) => env => f(a(env), b(env));
    function ternary() {
      const c = or();
      if (!peek('?')) return c;
      i++;
      const a = ternary(); expect(':'); const b = ternary();
      return env => (c(env) ? a(env) : b(env));
    }
    function or() { let a = and(); while (peek('||')) { i++; const l = a, r = and(); a = env => (l(env) || r(env) ? 1 : 0); } return a; }
    function and() { let a = cmp(); while (peek('&&')) { i++; const l = a, r = cmp(); a = env => (l(env) && r(env) ? 1 : 0); } return a; }
    function cmp() {
      const a = add();
      const ops = { '<': (x, y) => +(x < y), '>': (x, y) => +(x > y), '<=': (x, y) => +(x <= y), '>=': (x, y) => +(x >= y), '==': (x, y) => +(x === y), '!=': (x, y) => +(x !== y) };
      if (toks[i] && toks[i].k === 'op' && ops[toks[i].v]) { const f = ops[toks[i++].v]; return bin(a, add(), f); }
      return a;
    }
    function add() {
      let a = mul();
      while (peek('+') || peek('-')) { const o = toks[i++].v; a = bin(a, mul(), o === '+' ? (x, y) => x + y : (x, y) => x - y); }
      return a;
    }
    function mul() {
      let a = unary();
      while (peek('*') || peek('/') || peek('%')) {
        const o = toks[i++].v;
        a = bin(a, unary(), o === '*' ? (x, y) => x * y : o === '/' ? (x, y) => x / y : (x, y) => x % y);
      }
      return a;
    }
    function unary() {
      if (peek('-')) { i++; const a = unary(); return env => -a(env); }
      if (peek('+')) { i++; return unary(); }
      if (peek('!')) { i++; const a = unary(); return env => (a(env) ? 0 : 1); }
      return power();
    }
    function power() {
      const a = primary();
      if (peek('^')) { i++; return bin(a, unary(), Math.pow); }
      return a;
    }
    function primary() {
      const tk = toks[i++];
      if (!tk) throw new Error('The expression ends unexpectedly.');
      if (tk.k === 'num') { const v = tk.v; return () => v; }
      if (tk.k === 'op' && tk.v === '(') { const a = ternary(); expect(')'); return a; }
      if (tk.k === 'id') {
        const name = tk.v;
        if (peek('(')) {
          i++;
          const args = [];
          if (!peek(')')) { do { args.push(ternary()); } while (peek(',') && ++i); }
          expect(')');
          if (name === 'rand') return env => env.rand() * 2 - 1;
          if (name === 'randn') return env => env.randn();
          const f = EXPR_FUNCS[name];
          if (!f) throw new Error(`Unknown function "${name}".`);
          if (args.length === 1) { const a0 = args[0]; return env => f(a0(env)); }
          if (args.length === 2) { const a0 = args[0], a1 = args[1]; return env => f(a0(env), a1(env)); }
          return env => f(...args.map(a => a(env)));
        }
        if (EXPR_VARS.includes(name)) return env => env[name];
        if (name in EXPR_CONSTS) { const v = EXPR_CONSTS[name]; return () => v; }
        throw new Error(`Unknown name "${name}". Use t, T, x, n, fs, dt, pi, e or tau.`);
      }
      throw new Error(`Unexpected "${tk.v}".`);
    }
    const fn = ternary();
    if (i < toks.length) throw new Error(`Unexpected "${toks[i].v}".`);
    return fn;
  }

  // ------------------------------------------------------------------ layer types
  const p = (key, label, def, extra = {}) => ({ key, label, def, kind: 'number', ...extra });
  const sel = (key, label, options, def) => ({ key, label, def, kind: 'select', options });
  const FREQ = p('freq', 'Frequency (Hz)', 10, { min: 0, freq: true });
  const AMP = p('amp', 'Amplitude', 1);
  const PHASE = p('phase', 'Phase (\u00b0)', 0);
  const OFFSET = p('offset', 'DC offset', 0);
  const DELAY = p('delay', 'Delay (s)', 0, { min: 0 });
  const SEED = { key: 'seed', label: 'Seed', def: 1, kind: 'seed' };
  const RMS = p('amp', 'RMS level', 0.1, { min: 0 });
  const BANDLIMIT = { key: 'bandlimit', label: 'Band-limited (anti-aliased)', def: true, kind: 'check' };

  const TYPES = [
    { id: 'sine', group: 'Periodic', name: 'Sine', params: [FREQ, AMP, PHASE, OFFSET],
      desc: 'amplitude \u00d7 sin(2\u03c0 f t + phase) + offset.' },
    { id: 'square', group: 'Periodic', name: 'Square', params: [FREQ, AMP, PHASE, OFFSET, p('duty', 'Duty cycle (%)', 50, { min: 0, max: 100 }), BANDLIMIT],
      desc: 'Switches between +amplitude and \u2212amplitude. The duty cycle is the percentage of each period spent high. Band-limiting (PolyBLEP) softens the edges to reduce aliasing.' },
    { id: 'triangle', group: 'Periodic', name: 'Triangle', params: [FREQ, AMP, PHASE, OFFSET, p('symmetry', 'Symmetry (%)', 50, { min: 0, max: 100 })],
      desc: 'Symmetry is the percentage of each period spent rising: 50 % is a triangle, 100 % a rising and 0 % a falling sawtooth.' },
    { id: 'sawtooth', group: 'Periodic', name: 'Sawtooth', params: [FREQ, AMP, PHASE, OFFSET, sel('direction', 'Direction', [['up', 'Rising'], ['down', 'Falling']], 'up'), BANDLIMIT],
      desc: 'Linear ramp from \u2212amplitude to +amplitude each period, then an instant reset.' },
    { id: 'pulse', group: 'Periodic', name: 'Pulse train (trapezoid)', params: [p('freq', 'Repetition rate (Hz)', 2, { min: 0, freq: true }), p('amp', 'Height', 1),
      p('width', 'Width at top (s)', 0.1, { min: 0 }), p('rise', 'Rise time (s)', 0, { min: 0 }), p('fall', 'Fall time (s)', 0, { min: 0 }), DELAY, p('offset', 'Baseline', 0)],
      desc: 'Unipolar pulses from the baseline up to baseline + height, with linear rise and fall edges. A repetition rate of 0 gives a single pulse after the delay.' },
    { id: 'rectified', group: 'Periodic', name: 'Rectified sine', params: [FREQ, AMP, PHASE, OFFSET, sel('mode', 'Rectifier', [['full', 'Full-wave |sin|'], ['half', 'Half-wave max(0, sin)']], 'full')],
      desc: 'A rectified sine, as from a diode bridge (full-wave) or a single diode (half-wave).' },
    { id: 'harmonics', group: 'Periodic', name: 'Harmonic series (additive)', params: [p('freq', 'Fundamental (Hz)', 10, { min: 0, freq: true }), AMP, PHASE, OFFSET,
      p('count', 'Harmonics', 10, { min: 1, max: MAX_HARMONICS, step: 1 }), sel('parity', 'Harmonics used', [['all', 'All'], ['odd', 'Odd only'], ['even', 'Even only (+ fundamental)']], 'all'),
      sel('rolloff', 'Harmonic amplitude', [['1/n', '1/n'], ['1/n2', '1/n\u00b2'], ['flat', 'Equal']], '1/n'),
      sel('sign', 'Signs', [['same', 'All positive'], ['alternate', 'Alternating']], 'same')],
      desc: 'Sum of sine harmonics of the fundamental (Fourier series). Odd + 1/n gives a square wave, odd + 1/n\u00b2 + alternating a triangle and all + 1/n a sawtooth. Harmonics at or above the Nyquist frequency are left out, so the result never aliases.' },

    { id: 'chirp', group: 'Sweep & modulation', name: 'Frequency sweep (chirp)', params: [p('f0', 'Start frequency (Hz)', 1, { min: 0, freq: true }), p('f1', 'End frequency (Hz)', 100, { min: 0, freq: true }),
      AMP, PHASE, OFFSET, sel('law', 'Sweep law', [['linear', 'Linear'], ['log', 'Logarithmic (exponential)'], ['quadratic', 'Quadratic']], 'linear'),
      sel('mode', 'Repeat', [['once', 'Once, then hold the end frequency'], ['repeat', 'Repeat (sawtooth sweep)'], ['updown', 'Up and down (ping-pong)']], 'once'),
      p('period', 'Sweep time (s)', '', { min: 0, placeholder: 'layer length' }), sel('shape', 'Waveform', [['sine', 'Sine'], ['square', 'Square'], ['triangle', 'Triangle'], ['sawtooth', 'Sawtooth']], 'sine')],
      desc: 'A tone whose frequency sweeps from the start to the end frequency. The phase is integrated sample by sample, so it stays continuous for any sweep law.' },
    { id: 'am', group: 'Sweep & modulation', name: 'Amplitude modulation (AM)', params: [p('freq', 'Carrier (Hz)', 100, { min: 0, freq: true }), p('amp', 'Carrier amplitude', 1),
      p('fm', 'Modulation (Hz)', 5, { min: 0, freq: true }), p('depth', 'Depth (%)', 50, { min: 0 }), PHASE, OFFSET,
      sel('mode', 'Type', [['standard', 'Standard: (1 + m\u00b7sin) \u00d7 carrier'], ['dsbsc', 'Suppressed carrier: sin \u00d7 carrier']], 'standard')],
      desc: 'A carrier whose amplitude follows a sine modulation. For other modulating shapes, multiply layers together instead.' },
    { id: 'fm', group: 'Sweep & modulation', name: 'Frequency modulation (FM)', params: [p('freq', 'Carrier (Hz)', 100, { min: 0, freq: true }), AMP,
      p('fm', 'Modulation (Hz)', 5, { min: 0 }), p('dev', 'Peak deviation (Hz)', 20, { min: 0 }), PHASE, OFFSET],
      desc: 'A carrier whose frequency swings \u00b1deviation around the carrier frequency at the modulation rate.' },
    { id: 'burst', group: 'Sweep & modulation', name: 'Tone burst', params: [FREQ, AMP, p('on', 'Cycles on', 5, { min: 0 }), p('off', 'Cycles off', 5, { min: 0 }),
      p('bursts', 'Number of bursts', '', { min: 0, step: 1, placeholder: 'unlimited' }), PHASE, DELAY, OFFSET],
      desc: 'Repeating bursts of a whole number of sine cycles, each starting at the same phase. Add an envelope with "Repeat every" set to shape each burst.' },

    { id: 'step', group: 'Transients', name: 'Step', params: [DELAY, p('amp', 'Step height', 1), p('offset', 'Level before', 0), p('rise', 'Rise time (s)', 0, { min: 0 }),
      sel('edge', 'Edge', [['linear', 'Linear ramp'], ['smooth', 'S-curve'], ['exponential', 'Exponential (rise time = time constant)']], 'linear')],
      desc: 'Steps from the level before to level + height after the delay. With an exponential edge this is a first-order (RC) step response.' },
    { id: 'ramp', group: 'Transients', name: 'Ramp', params: [p('from', 'From', 0), p('to', 'To', 1),
      sel('curve', 'Curve', [['linear', 'Linear'], ['exp', 'Exponential (slow start)'], ['log', 'Logarithmic (fast start)'], ['scurve', 'S-curve']], 'linear')],
      desc: 'Goes from one value to another over the layer\u2019s time span. Set the layer start and end to limit it.' },
    { id: 'impulse', group: 'Transients', name: 'Impulse (single sample)', params: [DELAY, p('amp', 'Height', 1), OFFSET],
      desc: 'A single sample spike (unit impulse) at the sample nearest to the delay.' },
    { id: 'gaussian', group: 'Transients', name: 'Gaussian pulse / wavelet', params: [p('delay', 'Centre (s)', 1, { min: 0 }), p('sigma', 'Width \u03c3 (s)', 0.1, { min: 0 }), AMP, OFFSET,
      sel('shape', 'Shape', [['gauss', 'Gaussian bell'], ['ricker', 'Ricker (Mexican hat) wavelet'], ['deriv', 'Gaussian derivative']], 'gauss')],
      desc: 'A smooth bell-shaped pulse of the given standard deviation, or one of its wavelets.' },
    { id: 'damped', group: 'Transients', name: 'Damped sine (ringing)', params: [DELAY, FREQ, AMP, p('tau', 'Decay time constant (s)', 0.5, { min: 0 }), PHASE, OFFSET],
      desc: 'An exponentially decaying oscillation, like the response of a struck structure: amplitude \u00d7 e^(\u2212t/\u03c4) \u00d7 sin(2\u03c0 f t + phase).' },
    { id: 'exponential', group: 'Transients', name: 'Exponential', params: [DELAY, p('tau', 'Time constant (s)', 1, { min: 0 }), AMP, OFFSET,
      sel('mode', 'Shape', [['decay', 'Decay: e^(\u2212t/\u03c4)'], ['rise', 'Rise: 1 \u2212 e^(\u2212t/\u03c4)'], ['grow', 'Growth: e^(t/\u03c4)']], 'decay')],
      desc: 'An exponential curve that starts after the delay.' },
    { id: 'sinc', group: 'Transients', name: 'Sinc pulse', params: [p('delay', 'Centre (s)', 1, { min: 0 }), p('bw', 'Bandwidth (Hz)', 10, { min: 0, freq: true }), AMP, OFFSET],
      desc: 'sin(\u03c0 B t) / (\u03c0 B t): an ideal band-limited impulse with a flat spectrum up to the bandwidth B.' },

    { id: 'white', group: 'Noise', name: 'White noise', params: [RMS, OFFSET, sel('dist', 'Distribution', [['gauss', 'Gaussian (normal)'], ['uniform', 'Uniform']], 'gauss'), SEED],
      desc: 'Independent random samples with a flat spectrum. The level is the RMS (standard deviation).' },
    { id: 'colored', group: 'Noise', name: 'Coloured noise (pink, brown, \u2026)', params: [RMS, OFFSET,
      sel('color', 'Colour', [['pink', 'Pink (1/f, \u22123 dB/octave)'], ['brown', 'Brown / red (1/f\u00b2, \u22126 dB/octave)'], ['blue', 'Blue (+3 dB/octave)'], ['violet', 'Violet (+6 dB/octave)']], 'pink'), SEED],
      desc: 'Noise whose power changes with frequency. The level is the RMS of the generated noise.' },
    { id: 'bandnoise', group: 'Noise', name: 'Band-limited noise', params: [RMS, OFFSET,
      sel('band', 'Filter', [['lowpass', 'Low-pass'], ['highpass', 'High-pass'], ['bandpass', 'Band-pass']], 'lowpass'),
      p('f1', 'Cut-off / low edge (Hz)', 50, { min: 0, freq: true }), p('f2', 'High edge (Hz)', 200, { min: 0, freq: true }),
      sel('order', 'Order', [['2', '2 (12 dB/octave)'], ['4', '4 (24 dB/octave)'], ['6', '6 (36 dB/octave)'], ['8', '8 (48 dB/octave)']], '4'), SEED],
      desc: 'Gaussian white noise through a Butterworth filter. The band-pass uses the cut-off as its low edge and the high edge above it.' },
    { id: 'spikes', group: 'Noise', name: 'Impulse noise (spikes)', params: [p('rate', 'Average rate (per s)', 2, { min: 0 }), p('amp', 'Spike height', 1), OFFSET,
      sel('polarity', 'Polarity', [['bipolar', 'Positive and negative'], ['positive', 'Positive'], ['negative', 'Negative']], 'bipolar'),
      { key: 'randamp', label: 'Random heights (up to the spike height)', def: true, kind: 'check' }, SEED],
      desc: 'Random single-sample spikes (shot noise / glitches), occurring at the given average rate.' },
    { id: 'telegraph', group: 'Noise', name: 'Random telegraph', params: [p('rate', 'Switching rate (per s)', 2, { min: 0 }), AMP, OFFSET,
      sel('levels', 'Levels', [['bipolar', '\u00b1amplitude'], ['unipolar', '0 and amplitude']], 'bipolar'), SEED],
      desc: 'Switches randomly between two levels (popcorn / burst noise, or a random digital signal).' },
    { id: 'wander', group: 'Noise', name: 'Random drift (smooth)', params: [p('rate', 'Change rate (Hz)', 0.5, { min: 0 }), AMP, OFFSET,
      sel('interp', 'Interpolation', [['smooth', 'Smooth'], ['linear', 'Linear']], 'smooth'), SEED],
      desc: 'A slowly wandering random value between \u00b1amplitude, e.g. sensor drift or wind gusts. New random targets are picked at the change rate.' },

    { id: 'constant', group: 'Data & custom', name: 'Constant (DC)', params: [p('value', 'Value', 1)],
      desc: 'A fixed value. Combined with an envelope, it draws any piecewise shape, e.g. a thrust curve.' },
    { id: 'channel', group: 'Data & custom', name: 'Imported channel', params: [{ key: 'channel', label: 'Channel', def: null, kind: 'channel' },
      p('gain', 'Multiply by', 1), p('offset', 'Then add', 0),
      sel('method', 'Resampling', [['linear', 'Linear interpolation'], ['nearest', 'Nearest sample']], 'linear'),
      sel('outside', 'Outside its time range', [['zero', 'Use 0'], ['hold', 'Hold the first / last value'], ['gap', 'Leave a gap']], 'zero')],
      desc: 'Values of a loaded channel, as displayed (after its zero, conversion and time shift), resampled onto this signal\u2019s sample times. Use it to add noise to real data or to modulate it.' },
    { id: 'expression', group: 'Data & custom', name: 'Formula', params: [{ key: 'expr', label: 'f(t) =', def: 'sin(2*pi*5*t) * exp(-t)', kind: 'text' }, SEED],
      desc: 'Any formula of t (s since layer start), T (signal time, s), x (result of the layers above), n (sample number), fs (sample rate) and dt. ' +
        'Operators: + \u2212 * / % ^, comparisons, && || !, c ? a : b. Functions: sin cos tan asin acos atan atan2 sinh cosh tanh exp log log10 log2 sqrt cbrt abs sign floor ceil round trunc ' +
        'min max pow hypot clamp frac mod step rect tri sinc square saw triangle if, and rand() (uniform \u00b11) and randn() (Gaussian). Constants pi, e, tau.' }
  ];
  const TYPE_MAP = Object.fromEntries(TYPES.map(t => [t.id, t]));

  const OPS = [
    { id: 'add', name: 'Add', symbol: '+' },
    { id: 'subtract', name: 'Subtract', symbol: '\u2212' },
    { id: 'multiply', name: 'Multiply (modulate)', symbol: '\u00d7' },
    { id: 'divide', name: 'Divide', symbol: '\u00f7' },
    { id: 'min', name: 'Minimum', symbol: 'min' },
    { id: 'max', name: 'Maximum', symbol: 'max' },
    { id: 'replace', name: 'Replace', symbol: '=' }
  ];

  // ------------------------------------------------------------------ envelopes
  const ENV_INTERP = [['linear', 'Linear'], ['smooth', 'Smooth (S-curve)'], ['exponential', 'Exponential (RC-like)'], ['step', 'Step (hold)']];

  function defaultEnvelope() {
    return { enabled: false, interp: 'linear', repeat: '', points: [{ x: 0, y: 1 }, { x: 1, y: 1 }] };
  }

  // Envelope shapes as point lists, x as a fraction of the envelope length.
  const ENV_PRESETS = [
    { id: 'flat', name: 'Flat', points: [[0, 1], [1, 1]] },
    { id: 'fadein', name: 'Fade in', points: [[0, 0], [1, 1]] },
    { id: 'fadeout', name: 'Fade out', points: [[0, 1], [1, 0]] },
    { id: 'fadeinout', name: 'Fade in and out', points: [[0, 0], [0.1, 1], [0.9, 1], [1, 0]] },
    { id: 'triangle', name: 'Triangle', points: [[0, 0], [0.5, 1], [1, 0]] },
    { id: 'decay', name: 'Exponential decay', interp: 'exponential', points: [[0, 1], [1, 0]] },
    { id: 'attack', name: 'Exponential attack', interp: 'exponential', points: [[0, 0], [1, 1]] },
    { id: 'pluck', name: 'Pluck (fast attack, decay)', interp: 'exponential', points: [[0, 0], [0.02, 1], [1, 0]] },
    { id: 'bell', name: 'Gaussian bell', interp: 'smooth', points: Array.from({ length: 13 }, (_, k) => [k / 12, Math.exp(-0.5 * ((k / 12 - 0.5) / 0.15) ** 2)]) },
    { id: 'halfsine', name: 'Half sine', interp: 'smooth', points: Array.from({ length: 9 }, (_, k) => [k / 8, Math.sin(Math.PI * k / 8)]) },
    { id: 'gate', name: 'Gate (on in the middle)', interp: 'step', points: [[0, 0], [0.25, 1], [0.75, 0]] },
    { id: 'thrust', name: 'Motor thrust curve', interp: 'smooth', points: [[0, 0], [0.04, 1], [0.1, 0.85], [0.75, 0.75], [0.88, 0.3], [1, 0]] }
  ];

  function adsrPoints(a, d, s, r, length) {
    const L = length > 0 ? length : 1, A = Math.max(0, a) / L, D = Math.max(0, d) / L, R = Math.max(0, r) / L;
    const S = clamp(Number.isFinite(s) ? s : 0.7, 0, 1e9);
    let x1 = Math.min(1, A), x2 = Math.min(1, x1 + D), x3 = Math.max(x2, 1 - R);
    return [{ x: 0, y: 0 }, { x: x1, y: 1 }, { x: x2, y: S }, { x: x3, y: S }, { x: 1, y: 0 }];
  }

  // Returns f(localTime) -> gain, or null when the envelope is off. length: layer length in s.
  function envelopeFunction(env, length) {
    if (!env || !env.enabled || !Array.isArray(env.points) || !env.points.length) return null;
    const pts = env.points.map(q => ({ x: clamp(+q.x || 0, 0, 1), y: +q.y || 0 })).sort((a, b) => a.x - b.x);
    const xs = pts.map(q => q.x), ys = pts.map(q => q.y), n = pts.length;
    const rep = num(env.repeat), repeat = rep > 0;
    const L = repeat ? rep : length;
    const interp = env.interp || 'linear';
    const K = 5, EK = 1 - Math.exp(-K);
    return tl => {
      let u = L > 0 ? tl / L : 0;
      if (repeat) u = frac(u);
      if (u <= xs[0]) return ys[0];
      if (u >= xs[n - 1]) return ys[n - 1];
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= u) lo = mid; else hi = mid; }
      const x0 = xs[lo], x1 = xs[hi], y0 = ys[lo], y1 = ys[hi];
      if (interp === 'step') return y0;
      const s = x1 > x0 ? (u - x0) / (x1 - x0) : 1;
      if (interp === 'smooth') return y0 + (y1 - y0) * smoothstep(s);
      if (interp === 'exponential') return y0 + (y1 - y0) * (1 - Math.exp(-K * s)) / EK;
      return y0 + (y1 - y0) * s;
    };
  }

  // ------------------------------------------------------------------ defaults
  function defaultParams(type) {
    const out = {};
    for (const ps of TYPE_MAP[type].params) out[ps.key] = ps.kind === 'seed' ? randomSeed() : ps.def;
    return out;
  }
  function defaultLayer(type = 'sine') {
    return { type, enabled: true, op: 'add', start: '', end: '', params: defaultParams(type), envelope: defaultEnvelope() };
  }
  function defaultConfig() {
    return {
      version: 1, name: 'Signal', units: '', color: '',
      timing: { source: 'custom', channel: null, rate: 1000, duration: 10, start: 0 },
      layers: [defaultLayer('sine')],
      output: { normalize: '', gain: 1, offset: 0, clipMin: '', clipMax: '', quantize: '' }
    };
  }
  // Changes a layer's type, keeping the values of parameters that both types share (frequency, amplitude, ...).
  function changeLayerType(layer, type) {
    const old = layer.params || {}, params = defaultParams(type);
    for (const ps of TYPE_MAP[type].params) {
      if (ps.key in old && old[ps.key] !== undefined && (ps.kind === 'number' || ps.kind === 'seed')) params[ps.key] = old[ps.key];
    }
    layer.type = type;
    layer.params = params;
  }

  function param(layer, key) {
    const ps = TYPE_MAP[layer.type].params.find(q => q.key === key);
    const v = layer.params ? layer.params[key] : undefined;
    if (!ps) return v;
    if (ps.kind === 'number' || ps.kind === 'seed') {
      const x = num(v);
      return Number.isFinite(x) ? x : num(ps.def);
    }
    if (ps.kind === 'check') return v === undefined ? !!ps.def : !!v;
    return v === undefined || v === '' ? ps.def : v;
  }

  // ------------------------------------------------------------------ timeline
  // Returns display times in ms for a custom timeline: start + i / rate for i = 0 .. round(duration * rate).
  function customTimes(timing) {
    const rate = num(timing.rate), dur = num(timing.duration), start = num(timing.start) || 0;
    if (!(rate > 0)) throw new Error('The sample rate must be greater than 0.');
    if (!(dur > 0)) throw new Error('The duration must be greater than 0.');
    const n = Math.round(dur * rate) + 1;
    if (n > MAX_SAMPLES) throw new Error(`That is ${n.toLocaleString()} samples; the limit is ${MAX_SAMPLES.toLocaleString()}. Lower the sample rate or the duration.`);
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = (start + i / rate) * 1000;
    return out;
  }

  // ------------------------------------------------------------------ filters for band-limited noise
  function biquad(kind, f, fs, Q) {
    const w = TAU * f / fs, c = Math.cos(w), al = Math.sin(w) / (2 * Q);
    let b0, b1, b2;
    if (kind === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; } else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
    const a0 = 1 + al;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
  }
  function butterworth(kind, f, fs, order) {
    const out = [];
    for (let k = 1; k <= order / 2; k++) out.push(biquad(kind, f, fs, 1 / (2 * Math.sin((2 * k - 1) * Math.PI / (2 * order)))));
    return out;
  }
  function runFilters(chain, x) {
    for (const s of chain) {
      const y = s.b0 * x + s.b1 * s.x1 + s.b2 * s.x2 - s.a1 * s.y1 - s.a2 * s.y2;
      s.x2 = s.x1; s.x1 = x; s.y2 = s.y1; s.y1 = y;
      x = y;
    }
    return x;
  }

  function normaliseRms(out, target, offset, removeMean) {
    const m = out.length;
    let mean = 0;
    if (removeMean) { for (let k = 0; k < m; k++) mean += out[k]; mean /= m || 1; }
    let ss = 0;
    for (let k = 0; k < m; k++) { const d = out[k] - mean; ss += d * d; }
    const rms = Math.sqrt(ss / (m || 1)), g = rms > 0 ? target / rms : 0;
    for (let k = 0; k < m; k++) out[k] = (out[k] - mean) * g + offset;
  }

  // ------------------------------------------------------------------ layer generation
  // t: display times (s) of the whole signal; [i0, i1): samples inside the layer; ls: layer start (s).
  // ctx: { fs, timesMs, acc, resolveChannel }. Returns the layer's values for those samples (before the envelope).
  function computeLayer(L, t, i0, i1, ls, le, ctx) {
    const m = i1 - i0, out = new Float64Array(m);
    if (m <= 0) return out;
    const g = key => param(L, key);
    const amp = g('amp'), off = g('offset');
    const dtAt = i => (i > 0 ? t[i] - t[i - 1] : t.length > 1 ? t[1] - t[0] : 0);
    const seed = () => mulberry32(g('seed') | 0);
    switch (L.type) {
      case 'sine': {
        const f = g('freq'), ph = g('phase') / 360;
        for (let k = 0; k < m; k++) out[k] = off + amp * Math.sin(TAU * (f * (t[i0 + k] - ls) + ph));
        break;
      }
      case 'square': {
        const f = g('freq'), ph = g('phase') / 360, duty = clamp(g('duty') / 100, 0, 1), bl = g('bandlimit') && duty > 0 && duty < 1;
        for (let k = 0; k < m; k++) {
          const i = i0 + k, x = frac(f * (t[i] - ls) + ph);
          let v = x < duty ? 1 : -1;
          if (bl) { const d = f * dtAt(i); if (d > 0 && d < 0.5) v += polyBlep(x, d) - polyBlep(frac(x + 1 - duty), d); }
          out[k] = off + amp * v;
        }
        break;
      }
      case 'triangle': {
        const f = g('freq'), ph = g('phase') / 360, s = clamp(g('symmetry') / 100, 0, 1);
        for (let k = 0; k < m; k++) out[k] = off + amp * triWave(f * (t[i0 + k] - ls) + ph, s);
        break;
      }
      case 'sawtooth': {
        const f = g('freq'), ph = g('phase') / 360, sgn = g('direction') === 'down' ? -1 : 1, bl = g('bandlimit');
        for (let k = 0; k < m; k++) {
          const i = i0 + k, x = frac(f * (t[i] - ls) + ph + 0.5);
          let v = 2 * x - 1;
          if (bl) { const d = f * dtAt(i); if (d > 0 && d < 0.5) v -= polyBlep(x, d); }
          out[k] = off + amp * sgn * v;
        }
        break;
      }
      case 'pulse': {
        const f = g('freq'), r = Math.max(0, g('rise')), w = Math.max(0, g('width')), fl = Math.max(0, g('fall')), d = g('delay');
        const P = f > 0 ? 1 / f : Infinity;
        for (let k = 0; k < m; k++) {
          let x = t[i0 + k] - ls - d;
          if (P < Infinity) x -= P * Math.floor(x / P);
          let s = 0;
          if (x >= 0) s = x < r ? x / r : x < r + w ? 1 : x < r + w + fl ? 1 - (x - r - w) / fl : 0;
          out[k] = off + amp * s;
        }
        break;
      }
      case 'rectified': {
        const f = g('freq'), ph = g('phase') / 360, half = g('mode') === 'half';
        for (let k = 0; k < m; k++) { const s = Math.sin(TAU * (f * (t[i0 + k] - ls) + ph)); out[k] = off + amp * (half ? Math.max(0, s) : Math.abs(s)); }
        break;
      }
      case 'harmonics': {
        const f = g('freq'), ph = g('phase') / 360, N = clamp(Math.round(g('count')), 1, MAX_HARMONICS);
        const parity = g('parity'), roll = g('rolloff'), alt = g('sign') === 'alternate', nyq = ctx.fs / 2;
        const hs = [];
        for (let n = 1, used = 0; used < N && n * f < nyq; n++) {
          if (parity === 'odd' && n % 2 === 0) continue;
          if (parity === 'even' && n > 1 && n % 2 === 1) continue;
          let a = roll === '1/n' ? 1 / n : roll === '1/n2' ? 1 / (n * n) : 1;
          if (alt && used % 2 === 1) a = -a;
          hs.push([n, a]);
          used++;
        }
        for (let k = 0; k < m; k++) {
          const x = f * (t[i0 + k] - ls) + ph;
          let s = 0;
          for (const [n, a] of hs) s += a * Math.sin(TAU * n * x);
          out[k] = off + amp * s;
        }
        break;
      }
      case 'chirp': {
        const f0 = g('f0'), f1 = g('f1'), law = g('law'), mode = g('mode'), shape = g('shape');
        const per = num(L.params.period), Ps = per > 0 ? per : Math.max(le - ls, 1e-12);
        if (law === 'log' && !(f0 > 0 && f1 > 0)) throw new Error('A logarithmic sweep needs start and end frequencies above 0.');
        const freqAt = tau => {
          let u = tau / Ps;
          if (mode === 'repeat') u = frac(u);
          else if (mode === 'updown') { const w = frac(u / 2) * 2; u = w <= 1 ? w : 2 - w; }
          else u = clamp(u, 0, 1);
          return law === 'log' ? f0 * Math.pow(f1 / f0, u) : law === 'quadratic' ? f0 + (f1 - f0) * u * u : f0 + (f1 - f0) * u;
        };
        let tau = t[i0] - ls, fPrev = freqAt(tau);
        let cyc = g('phase') / 360 + 0.5 * (freqAt(0) + fPrev) * tau;
        for (let k = 0; k < m; k++) {
          if (k > 0) {
            const tn = t[i0 + k] - ls, fn = freqAt(tn);
            cyc += 0.5 * (fPrev + fn) * (tn - tau);
            tau = tn; fPrev = fn;
          }
          out[k] = off + amp * shapeAt(shape, cyc);
        }
        break;
      }
      case 'am': {
        const fc = g('freq'), fm = g('fm'), mdep = g('depth') / 100, ph = g('phase') / 360, dsb = g('mode') === 'dsbsc';
        for (let k = 0; k < m; k++) {
          const x = t[i0 + k] - ls, mod = Math.sin(TAU * fm * x);
          out[k] = off + amp * (dsb ? mod : 1 + mdep * mod) * Math.sin(TAU * (fc * x + ph));
        }
        break;
      }
      case 'fm': {
        const fc = g('freq'), fm = g('fm'), beta = fm > 0 ? g('dev') / fm : 0, ph = g('phase') / 360;
        for (let k = 0; k < m; k++) { const x = t[i0 + k] - ls; out[k] = off + amp * Math.sin(TAU * (fc * x + ph) + beta * Math.sin(TAU * fm * x)); }
        break;
      }
      case 'burst': {
        const f = g('freq'), on = Math.max(0, g('on')), offc = Math.max(0, g('off')), ph = g('phase') / 360, d = g('delay');
        const nb = num(L.params.bursts), maxB = nb > 0 ? Math.round(nb) : Infinity;
        const Pb = f > 0 ? (on + offc) / f : Infinity, Ton = f > 0 ? on / f : 0;
        for (let k = 0; k < m; k++) {
          const x = t[i0 + k] - ls - d;
          let v = 0;
          if (x >= 0 && Pb > 0) {
            const b = Math.floor(x / Pb), w = x - b * Pb;
            if (b < maxB && w < Ton) v = Math.sin(TAU * (f * w + ph));
          }
          out[k] = off + amp * v;
        }
        break;
      }
      case 'step': {
        const d = g('delay'), r = Math.max(0, g('rise')), edge = g('edge');
        for (let k = 0; k < m; k++) {
          const x = t[i0 + k] - ls - d;
          let s;
          if (x < 0) s = 0;
          else if (!(r > 0)) s = 1;
          else if (edge === 'exponential') s = 1 - Math.exp(-x / r);
          else { s = Math.min(1, x / r); if (edge === 'smooth') s = smoothstep(s); }
          out[k] = off + amp * s;
        }
        break;
      }
      case 'ramp': {
        const a = g('from'), b = g('to'), curve = g('curve'), span = le - ls, K = 4;
        for (let k = 0; k < m; k++) {
          const u = span > 0 ? clamp((t[i0 + k] - ls) / span, 0, 1) : 1;
          const s = curve === 'exp' ? (Math.exp(K * u) - 1) / (Math.exp(K) - 1) : curve === 'log' ? (1 - Math.exp(-K * u)) / (1 - Math.exp(-K)) :
            curve === 'scurve' ? smoothstep(u) : u;
          out[k] = a + (b - a) * s;
        }
        break;
      }
      case 'impulse': {
        out.fill(off);
        const target = ls + g('delay');
        let best = -1, bd = Infinity;
        for (let k = 0; k < m; k++) { const dd = Math.abs(t[i0 + k] - target); if (dd < bd) { bd = dd; best = k; } }
        const dt = Math.max(dtAt(i0 + Math.max(best, 0)), 1e-15);
        if (best >= 0 && bd <= dt / 2 + 1e-12) out[best] = off + amp;
        break;
      }
      case 'gaussian': {
        const c = g('delay'), sg = Math.max(1e-15, g('sigma')), shape = g('shape');
        for (let k = 0; k < m; k++) {
          const x = (t[i0 + k] - ls - c) / sg, e = Math.exp(-0.5 * x * x);
          // The derivative is scaled so its peaks are at \u00b1amplitude.
          const v = shape === 'ricker' ? (1 - x * x) * e : shape === 'deriv' ? -x * e * Math.sqrt(Math.E) : e;
          out[k] = off + amp * v;
        }
        break;
      }
      case 'damped': {
        const d = g('delay'), f = g('freq'), tau = Math.max(1e-15, g('tau')), ph = g('phase') / 360;
        for (let k = 0; k < m; k++) {
          const x = t[i0 + k] - ls - d;
          out[k] = off + (x < 0 ? 0 : amp * Math.exp(-x / tau) * Math.sin(TAU * (f * x + ph)));
        }
        break;
      }
      case 'exponential': {
        const d = g('delay'), tau = Math.max(1e-15, g('tau')), mode = g('mode');
        for (let k = 0; k < m; k++) {
          const x = t[i0 + k] - ls - d;
          const v = x < 0 ? 0 : mode === 'rise' ? 1 - Math.exp(-x / tau) : mode === 'grow' ? Math.exp(x / tau) : Math.exp(-x / tau);
          out[k] = off + amp * v;
        }
        break;
      }
      case 'sinc': {
        const c = g('delay'), B = g('bw');
        for (let k = 0; k < m; k++) out[k] = off + amp * sinc(B * (t[i0 + k] - ls - c));
        break;
      }
      case 'white': {
        const rnd = seed();
        if (g('dist') === 'uniform') { const h = amp * Math.sqrt(3); for (let k = 0; k < m; k++) out[k] = off + h * (rnd() * 2 - 1); }
        else { const gs = gaussianFrom(rnd); for (let k = 0; k < m; k++) out[k] = off + amp * gs(); }
        break;
      }
      case 'colored': {
        const gs = gaussianFrom(seed()), color = g('color'), WARM = 4096;
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, br = 0, prev = 0;
        const pink = w => {   // Paul Kellet's refined pink noise filter
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.96900 * b2 + w * 0.1538520;
          b3 = 0.86650 * b3 + w * 0.3104856; b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
          const y = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
          b6 = w * 0.115926;
          return y;
        };
        const next = () => {
          const w = gs();
          let y;
          if (color === 'brown') { br = 0.998 * br + w; y = br; }
          else if (color === 'blue') { const pk = pink(w); y = pk - prev; prev = pk; }
          else if (color === 'violet') { y = w - prev; prev = w; }
          else y = pink(w);
          return y;
        };
        for (let k = 0; k < WARM; k++) next();
        for (let k = 0; k < m; k++) out[k] = next();
        normaliseRms(out, amp, off, true);
        break;
      }
      case 'bandnoise': {
        const fs = ctx.fs, nyq = fs / 2, band = g('band'), order = clamp(parseInt(g('order'), 10) || 4, 2, 8) & ~1;
        const f1 = g('f1'), f2 = g('f2');
        if (!(f1 > 0) || f1 >= nyq) throw new Error(`The cut-off frequency must be between 0 and the Nyquist frequency (${+nyq.toPrecision(4)} Hz).`);
        let chain;
        if (band === 'lowpass') chain = butterworth('lowpass', f1, fs, order);
        else if (band === 'highpass') chain = butterworth('highpass', f1, fs, order);
        else {
          if (!(f2 > f1) || f2 >= nyq) throw new Error('The high edge must be above the low edge and below the Nyquist frequency.');
          chain = [...butterworth('highpass', f1, fs, order), ...butterworth('lowpass', f2, fs, order)];
        }
        const gs = gaussianFrom(seed());
        const warm = Math.min(200000, Math.ceil(20 * fs / f1) + 64);
        for (let k = 0; k < warm; k++) runFilters(chain, gs());
        for (let k = 0; k < m; k++) out[k] = runFilters(chain, gs());
        normaliseRms(out, amp, off, band !== 'lowpass');
        break;
      }
      case 'spikes': {
        const rnd = seed(), rate = Math.max(0, g('rate')), pol = g('polarity'), ra = g('randamp');
        for (let k = 0; k < m; k++) {
          let v = 0;
          if (rnd() < rate * dtAt(i0 + k)) {
            const h = ra ? rnd() : 1;
            const s = pol === 'positive' ? 1 : pol === 'negative' ? -1 : (rnd() < 0.5 ? -1 : 1);
            v = s * h;
          }
          out[k] = off + amp * v;
        }
        break;
      }
      case 'telegraph': {
        const rnd = seed(), rate = Math.max(0, g('rate')), uni = g('levels') === 'unipolar';
        let st = rnd() < 0.5;
        for (let k = 0; k < m; k++) {
          if (k > 0 && rnd() < rate * dtAt(i0 + k)) st = !st;
          out[k] = off + amp * (st ? 1 : uni ? 0 : -1);
        }
        break;
      }
      case 'wander': {
        const rnd = seed(), rate = Math.max(1e-12, g('rate')), smooth = g('interp') !== 'linear';
        let kn = -1, va = 0, vb = rnd() * 2 - 1;
        for (let k = 0; k < m; k++) {
          const pos = (t[i0 + k] - ls) * rate, j = Math.floor(pos);
          while (kn < j) { va = vb; vb = rnd() * 2 - 1; kn++; }
          const s = pos - j;
          out[k] = off + amp * (va + (vb - va) * (smooth ? smoothstep(s) : s));
        }
        break;
      }
      case 'constant': out.fill(g('value')); break;
      case 'channel': {
        const ch = ctx.resolveChannel(L.params.channel);
        if (!ch) throw new Error('The channel for this layer is not loaded. Pick another channel.');
        if (!F.combine) throw new Error('Channel resampling is not available.');
        const v = F.combine.resample(ch, ctx.timesMs.subarray(i0, i1), g('method') === 'nearest' ? 'nearest' : 'linear');
        const outside = g('outside'), gain = g('gain');
        if (outside === 'hold') {
          let first = -1, last = -1;
          for (let k = 0; k < m; k++) if (v[k] === v[k]) { if (first < 0) first = k; last = k; }
          if (first >= 0) { for (let k = 0; k < first; k++) v[k] = v[first]; for (let k = last + 1; k < m; k++) v[k] = v[last]; }
        }
        const tr = ch.parent.sampleTimes, n = Math.min(tr.length, ch.length);
        const r0 = n ? tr[0] + ch.timeShift : 0, r1 = n ? ch.parent.getMaxTime() + ch.timeShift : 0;
        for (let k = 0; k < m; k++) {
          let x = v[k];
          // Outside the channel's time range, 0 unless gaps were asked for; gaps inside the data stay gaps.
          if (x !== x && outside === 'zero') { const tm = ctx.timesMs[i0 + k]; if (tm < r0 || tm > r1) x = 0; }
          out[k] = x * gain + off;
        }
        break;
      }
      case 'expression': {
        const fn = compileExpression(L.params.expr);
        const rnd = seed(), env = { t: 0, T: 0, x: 0, n: 0, fs: ctx.fs, dt: 0, rand: rnd, randn: gaussianFrom(rnd) };
        for (let k = 0; k < m; k++) {
          const i = i0 + k;
          env.T = t[i]; env.t = t[i] - ls; env.x = ctx.acc[i]; env.n = i; env.dt = dtAt(i);
          out[k] = +fn(env);
        }
        break;
      }
      default: throw new Error(`Unknown layer type "${L.type}".`);
    }
    return out;
  }

  // Highest frequency a layer produces, for the aliasing warning (0 when not applicable).
  function layerMaxFrequency(L) {
    const g = key => param(L, key);
    switch (L.type) {
      case 'chirp': return Math.max(g('f0'), g('f1'));
      case 'am': return g('freq') + g('fm');
      case 'fm': return g('freq') + g('dev') + g('fm');
      case 'sinc': return g('bw') / 2;
      case 'sine': case 'square': case 'triangle': case 'sawtooth': case 'rectified': case 'burst': case 'damped': case 'pulse': return g('freq');
      default: return 0;
    }
  }

  function applyOp(op, a, v) {
    switch (op) {
      case 'subtract': return a - v;
      case 'multiply': return a * v;
      case 'divide': return a / v;
      case 'min': return a < v ? a : v;
      case 'max': return a > v ? a : v;
      case 'replace': return v;
      default: return a + v;
    }
  }

  // timesMs: increasing display times (ms). Returns { values, layer (the captured layer's own values, NaN where it is
  // inactive), warnings, fs }. opts: { captureLayer: index, resolveChannel(ref) }.
  function generate(cfg, timesMs, opts = {}) {
    const n = timesMs.length;
    if (!n) throw new Error('There are no sample times.');
    if (n > MAX_SAMPLES) throw new Error(`Too many samples (${n.toLocaleString()}); the limit is ${MAX_SAMPLES.toLocaleString()}.`);
    const t = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = timesMs[i] / 1000;
      if (i && !(t[i] >= t[i - 1])) throw new Error('The sample times are not in increasing order.');
    }
    const T0 = t[0], T1 = t[n - 1];
    const fs = n > 1 && T1 > T0 ? (n - 1) / (T1 - T0) : 1;
    const acc = new Float64Array(n);
    const warnings = [];
    let captured = null;
    const ctx = { fs, timesMs, acc, resolveChannel: opts.resolveChannel || (() => null) };
    (cfg.layers || []).forEach((L, idx) => {
      if (!TYPE_MAP[L.type]) throw new Error(`Layer ${idx + 1}: unknown type "${L.type}".`);
      const cap = idx === opts.captureLayer;
      if (!L.enabled && !cap) return;
      const s = num(L.start), e = num(L.end);
      const ls = Number.isFinite(s) ? s : T0, le = Number.isFinite(e) ? e : T1;
      if (le < ls) throw new Error(`Layer ${idx + 1}: the end time is before the start time.`);
      let i0 = 0;
      while (i0 < n && t[i0] < ls - 1e-12) i0++;
      let i1 = i0;
      while (i1 < n && t[i1] <= le + 1e-12) i1++;
      let vals;
      try {
        vals = computeLayer(L, t, i0, i1, ls, le, ctx);
      } catch (err) {
        throw new Error(`Layer ${idx + 1} (${TYPE_MAP[L.type].name}): ${err.message || err}`);
      }
      const env = envelopeFunction(L.envelope, le - ls);
      if (env) for (let k = 0; k < vals.length; k++) vals[k] *= env(t[i0 + k] - ls);
      if (cap) { captured = new Float64Array(n).fill(NaN); captured.set(vals, i0); }
      if (!L.enabled) return;
      const fmax = layerMaxFrequency(L);
      if (fmax >= fs / 2) warnings.push(`Layer ${idx + 1} reaches ${+fmax.toPrecision(4)} Hz, at or above the Nyquist frequency (${+(fs / 2).toPrecision(4)} Hz), so it will alias.`);
      const op = L.op || 'add';
      for (let k = 0; k < vals.length; k++) acc[i0 + k] = applyOp(op, acc[i0 + k], vals[k]);
    });

    const o = cfg.output || {};
    const norm = num(o.normalize), gain = num(o.gain), offset = num(o.offset);
    const lo = num(o.clipMin), hi = num(o.clipMax), q = num(o.quantize);
    if (norm > 0) {
      let pk = 0;
      for (let i = 0; i < n; i++) { const a = Math.abs(acc[i]); if (a > pk && a < Infinity) pk = a; }
      if (pk > 0) { const k = norm / pk; for (let i = 0; i < n; i++) acc[i] *= k; }
    }
    const G = Number.isFinite(gain) ? gain : 1, B = Number.isFinite(offset) ? offset : 0;
    let clipped = 0;
    for (let i = 0; i < n; i++) {
      let v = acc[i] * G + B;
      if (v < lo) { v = lo; clipped++; } else if (v > hi) { v = hi; clipped++; }
      if (q > 0) v = Math.round(v / q) * q;
      acc[i] = Number.isFinite(v) ? v : NaN;
    }
    if (clipped) warnings.push(`${clipped.toLocaleString()} samples (${(100 * clipped / n).toPrecision(3)} %) were clipped.`);
    return { values: acc, layer: captured, warnings, fs, t0: T0, t1: T1 };
  }

  function stats(values) {
    let n = 0, mn = Infinity, mx = -Infinity, s = 0, ss = 0, gaps = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== v) { gaps++; continue; }
      n++; s += v; ss += v * v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const mean = n ? s / n : NaN, rms = n ? Math.sqrt(ss / n) : NaN;
    const std = n ? Math.sqrt(Math.max(0, ss / n - mean * mean)) : NaN;
    return { count: n, gaps, min: mn, max: mx, mean, rms, std, pp: mx - mn, crest: rms > 0 ? Math.max(Math.abs(mn), Math.abs(mx)) / rms : NaN };
  }

  function layerSummary(L) {
    const T = TYPE_MAP[L.type];
    if (!T) return L.type;
    const g = key => param(L, key);
    const f = v => String(+(+v).toPrecision(4));
    switch (L.type) {
      case 'sine': case 'square': case 'triangle': case 'sawtooth': case 'rectified': case 'burst': case 'damped':
        return `${T.name} ${f(g('freq'))} Hz`;
      case 'harmonics': return `Harmonics of ${f(g('freq'))} Hz`;
      case 'pulse': return `Pulses ${f(g('freq'))} Hz`;
      case 'chirp': return `Sweep ${f(g('f0'))}\u2013${f(g('f1'))} Hz`;
      case 'am': return `AM ${f(g('freq'))} Hz / ${f(g('fm'))} Hz`;
      case 'fm': return `FM ${f(g('freq'))} Hz \u00b1${f(g('dev'))} Hz`;
      case 'white': return `White noise ${f(g('amp'))} RMS`;
      case 'colored': return `${g('color')[0].toUpperCase()}${g('color').slice(1)} noise ${f(g('amp'))} RMS`;
      case 'bandnoise': return `Noise ${g('band')} ${f(g('f1'))}${g('band') === 'bandpass' ? `\u2013${f(g('f2'))}` : ''} Hz`;
      case 'constant': return `Constant ${f(g('value'))}`;
      case 'channel': { const r = L.params.channel; return `Channel ${r && r.path ? r.path[r.path.length - 1] : '(none)'}`; }
      case 'expression': return `f(t) = ${String(L.params.expr || '').slice(0, 40)}`;
      default: return T.name;
    }
  }

  F.siggenEngine = {
    TYPES, TYPE_MAP, OPS, ENV_INTERP, ENV_PRESETS, MAX_SAMPLES,
    defaultConfig, defaultLayer, defaultEnvelope, changeLayerType, param, adsrPoints, envelopeFunction,
    customTimes, generate, stats, layerSummary, compileExpression, randomSeed, mulberry32
  };
})(typeof window !== 'undefined' ? (window.Fuse = window.Fuse || {}) : (globalThis.Fuse = globalThis.Fuse || {}));
