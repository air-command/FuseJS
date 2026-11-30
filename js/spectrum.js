// Spectrum (FFT) analysis of one channel over a time range.
// Uses Welch's method: the signal is split into 50%-overlapping, detrended and windowed segments whose
// power spectra are averaged. The result is a single-sided peak-amplitude spectrum, so a sinusoid of
// amplitude A shows a peak of height ~A (in the channel's units) regardless of the window chosen.
'use strict';
(function (F) {
  const $ = id => document.getElementById(id);
  const { lowerBound, niceStep, decimalsFor } = F;

  const MIN_SAMPLES = 16;
  const AUTO_MAX_FFT = 65536;
  const MAX_RESAMPLED = 1 << 24;

  // ------------------------------------------------------------------ DSP
  function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

  // In-place iterative radix-2 complex FFT; re.length must be a power of 2.
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
  }

  const cosineWindow = coeffs => (i, n) => {
    let s = 0;
    for (let k = 0; k < coeffs.length; k++) s += (k & 1 ? -1 : 1) * coeffs[k] * Math.cos(2 * Math.PI * k * i / n);
    return s;
  };
  // lobe: main-lobe half-width in resolution bins, used to keep peak picking off a peak's own skirt.
  const WINDOWS = {
    hann: { name: 'Hann', lobe: 2, fn: cosineWindow([0.5, 0.5]) },
    hamming: { name: 'Hamming', lobe: 2, fn: cosineWindow([0.54, 0.46]) },
    blackman: { name: 'Blackman', lobe: 3, fn: cosineWindow([0.42, 0.5, 0.08]) },
    flattop: { name: 'Flat top (accurate amplitude)', lobe: 5, fn: cosineWindow([0.21557895, 0.41663158, 0.277263158, 0.083578947, 0.006947368]) },
    rect: { name: 'Rectangular (none)', lobe: 1, fn: () => 1 }
  };

  // Picks the samples of a channel within [t0, t1] (data time, ms) and returns them on a uniform time grid.
  // Gaps (NaN) and irregular sample spacing are handled by linear interpolation at the median interval.
  function extractUniform(times, data, t0, t1) {
    const n = Math.min(times.length, data.length);
    const ts = [], vs = [];
    let skipped = false;
    for (let i = lowerBound(times, t0, n); i < n && times[i] <= t1; i++) {
      const t = times[i], v = data[i];
      if (v === v && t === t) { ts.push(t); vs.push(v); } else skipped = true;
    }
    const m = ts.length;
    if (m < MIN_SAMPLES) throw new Error(`Not enough samples in the selected range (${m}; at least ${MIN_SAMPLES} are needed).`);
    const diffs = new Float64Array(m - 1);
    let k = 0;
    for (let i = 1; i < m; i++) { const d = ts[i] - ts[i - 1]; if (d > 0) diffs[k++] = d; }
    if (!k) throw new Error('The samples in the selected range all have the same time.');
    const sorted = diffs.subarray(0, k).sort();
    const dt = sorted[k >> 1];
    const span = ts[m - 1] - ts[0];
    const regular = !skipped && k === m - 1 && sorted[0] >= dt * 0.99 && sorted[k - 1] <= dt * 1.01;
    if (regular) return { values: Float64Array.from(vs), dt: span / (m - 1), resampled: false, t0: ts[0], t1: ts[m - 1] };

    const count = Math.floor(span / dt) + 1;
    if (count > MAX_RESAMPLED) throw new Error('The sample spacing is too irregular to resample this range. Try a shorter range.');
    const out = new Float64Array(count);
    for (let i = 0, j = 0; i < count; i++) {
      const t = ts[0] + i * dt;
      while (j < m - 2 && ts[j + 1] < t) j++;
      const ta = ts[j], tb = ts[j + 1];
      out[i] = tb > ta ? vs[j] + (vs[j + 1] - vs[j]) * Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : vs[j];
    }
    return { values: out, dt, resampled: true, t0: ts[0], t1: ts[m - 1] };
  }

  function detrend(seg, len, mode) {
    if (mode === 'mean') {
      let s = 0;
      for (let i = 0; i < len; i++) s += seg[i];
      s /= len;
      for (let i = 0; i < len; i++) seg[i] -= s;
    } else if (mode === 'linear') {
      // Least-squares line through (i, seg[i]).
      const xm = (len - 1) / 2;
      let ym = 0;
      for (let i = 0; i < len; i++) ym += seg[i];
      ym /= len;
      let sxy = 0, sxx = 0;
      for (let i = 0; i < len; i++) { const dx = i - xm; sxy += dx * (seg[i] - ym); sxx += dx * dx; }
      const b = sxx ? sxy / sxx : 0;
      for (let i = 0; i < len; i++) seg[i] -= ym + b * (i - xm);
    }
  }

  // values: uniformly sampled; fs in Hz; opts: { window, fftSize ('auto' | power of 2), detrend }.
  function computeSpectrum(values, fs, opts = {}) {
    const N = values.length;
    const L = opts.fftSize && opts.fftSize !== 'auto' ? nextPow2(+opts.fftSize) : Math.min(nextPow2(N), AUTO_MAX_FFT);
    const segLen = Math.min(N, L);                   // shorter data is zero-padded up to L
    const hop = Math.max(1, segLen >> 1);
    const segments = segLen < N ? Math.floor((N - segLen) / hop) + 1 : 1;
    const wdef = WINDOWS[opts.window] || WINDOWS.hann, wfn = wdef.fn;
    const w = new Float64Array(segLen);
    let wsum = 0;
    for (let i = 0; i < segLen; i++) { w[i] = wfn(i, segLen); wsum += w[i]; }

    const bins = (L >> 1) + 1;
    const power = new Float64Array(bins);
    const re = new Float64Array(L), im = new Float64Array(L);
    for (let s = 0; s < segments; s++) {
      re.fill(0); im.fill(0);
      re.set(values.subarray(s * hop, s * hop + segLen));
      detrend(re, segLen, opts.detrend || 'mean');
      for (let i = 0; i < segLen; i++) re[i] *= w[i];
      fft(re, im);
      for (let k = 0; k < bins; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    }
    const freq = new Float64Array(bins), amp = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      freq[k] = k * fs / L;
      amp[k] = Math.sqrt(power[k] / segments) * (k === 0 || k === bins - 1 ? 1 : 2) / wsum;
    }
    return { freq, amp, fftSize: L, segLen, segments, df: fs / L, fs, lobe: wdef.lobe };
  }

  // Strongest local maxima in [fmin, fmax] (within 40 dB of the largest); frequency and amplitude refined by
  // parabolic interpolation on log amplitude.
  function findPeaks(spec, fmin, fmax, count = 6) {
    const { freq, amp, df } = spec;
    // Zero-padding makes bins narrower than the true resolution (fs / segLen), so scale the exclusion zone.
    const sep = Math.max(3, Math.ceil((spec.lobe + 3) * spec.fftSize / spec.segLen));
    const cands = [];
    for (let k = 1; k < amp.length - 1; k++) {
      if (freq[k] < fmin || freq[k] > fmax) continue;
      if (amp[k] > 0 && amp[k] >= amp[k - 1] && amp[k] > amp[k + 1]) cands.push(k);
    }
    cands.sort((a, b) => amp[b] - amp[a]);
    const picked = [];
    for (const k of cands) {
      if (picked.length >= count || amp[k] < amp[cands[0]] * 0.01) break;   // only list peaks within 40 dB of the strongest
      if (picked.some(p => Math.abs(p.bin - k) <= sep)) continue;   // skip the skirt and sidelobes of a larger peak
      const a = Math.log(amp[k - 1] || 1e-300), b = Math.log(amp[k]), c = Math.log(amp[k + 1] || 1e-300);
      const den = a - 2 * b + c;
      const d = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
      picked.push({ bin: k, freq: freq[k] + d * df, amp: Math.exp(b - 0.25 * (a - c) * d) });
    }
    return picked;
  }

  // ------------------------------------------------------------------ formatting
  function fmt(v, sig = 4) {
    if (!Number.isFinite(v)) return String(v);
    const a = Math.abs(v);
    if (a !== 0 && (a >= 1e6 || a < 1e-4)) return v.toExponential(sig - 1);
    return String(+v.toPrecision(sig));
  }
  const toDb = a => 20 * Math.log10(Math.max(a, 1e-30));

  // ------------------------------------------------------------------ dialog
  const PAD = { left: 62, right: 14, top: 12, bottom: 38 };
  const dlg = $('dlg-spectrum');
  const canvas = $('spec-canvas');
  const ctx = canvas.getContext('2d');
  const ui = {
    range: $('spec-range'), window: $('spec-window'), size: $('spec-size'), detrend: $('spec-detrend'),
    yscale: $('spec-yscale'), xscale: $('spec-xscale'), fmin: $('spec-fmin'), fmax: $('spec-fmax')
  };
  for (const [id, w] of Object.entries(WINDOWS)) ui.window.add(new Option(w.name, id));
  ui.size.add(new Option('Auto', 'auto'));
  for (let p = 256; p <= 1 << 20; p <<= 1) ui.size.add(new Option(p.toLocaleString(), String(p)));

  let session = null;    // { channel, ranges, samples, spec, peaks, hoverX }

  function open(channel, ranges) {
    if (!channel || channel.isString) return;
    session = { channel, ranges, samples: null, spec: null, peaks: [], hoverX: null };
    $('spec-title').textContent = `Spectrum \u2013 ${channel.labelStr || '(unnamed)'}`;
    ui.range.querySelector('[value="bars"]').disabled = !ranges.bars;
    if (ui.range.value === 'bars' && !ranges.bars) ui.range.value = 'view';
    if (ranges.bars && ranges.preferBars) ui.range.value = 'bars';
    dlg.returnValue = '';
    dlg.showModal();
    recompute(true);
  }

  function recompute(extract) {
    const s = session;
    if (!s) return;
    $('spec-error').textContent = '';
    try {
      if (extract || !s.samples) {
        if (!s.channel.parent.monotonic) throw new Error('The sample times of this data set are not in increasing order.');
        const [a, b] = s.ranges[ui.range.value] || s.ranges.all;
        const shift = s.channel.timeShift;
        s.samples = extractUniform(s.channel.parent.sampleTimes, s.channel.data, Math.min(a, b) - shift, Math.max(a, b) - shift);
      }
      const fs = 1000 / s.samples.dt;
      s.spec = computeSpectrum(s.samples.values, fs, { window: ui.window.value, fftSize: ui.size.value, detrend: ui.detrend.value });
      const conv = Math.abs(s.channel.conversion || 1);
      if (conv !== 1) for (let k = 0; k < s.spec.amp.length; k++) s.spec.amp[k] *= conv;
    } catch (e) {
      s.samples = s.spec = null;
      $('spec-error').textContent = e.message || String(e);
    }
    updateInfo();
    draw();
  }

  function freqLimits() {
    const sp = session.spec, nyq = sp.fs / 2, log = ui.xscale.value === 'log';
    let lo = parseFloat(ui.fmin.value), hi = parseFloat(ui.fmax.value);
    if (!(hi > 0) || hi > nyq) hi = nyq;
    if (!(lo >= 0)) lo = 0;
    if (log && lo < sp.df) lo = sp.df;
    if (!(lo < hi)) lo = log ? sp.df : 0;
    return [lo, hi];
  }

  function updateInfo() {
    const s = session, info = $('spec-info'), body = $('spec-peaks').tBodies[0];
    body.textContent = '';
    $('spec-csv').disabled = !s.spec;
    if (!s.spec) { info.textContent = ''; return; }
    const sm = s.samples, sp = s.spec;
    info.textContent = `${sm.values.length.toLocaleString()} samples over ${fmt((sm.t1 - sm.t0) / 1000)} s` +
      ` \u00b7 sample rate ${fmt(sp.fs)} Hz${sm.resampled ? ' (resampled to a uniform grid)' : ''}` +
      ` \u00b7 Nyquist ${fmt(sp.fs / 2)} Hz \u00b7 FFT ${sp.fftSize.toLocaleString()}` +
      (sp.segments > 1 ? ` \u00d7 ${sp.segments} averaged segments` : sp.segLen < sp.fftSize ? ' (zero-padded)' : '') +
      ` \u00b7 resolution ${fmt(sp.fs / sp.segLen)} Hz`;
    const [lo, hi] = freqLimits();
    s.peaks = findPeaks(sp, lo, hi);
    const units = s.channel.units;
    for (const p of s.peaks) {
      const tr = body.insertRow();
      tr.insertCell().textContent = fmt(p.freq);
      tr.insertCell().textContent = ui.yscale.value === 'db' ? `${toDb(p.amp).toFixed(1)} dB` : `${fmt(p.amp)} ${units}`;
      tr.title = `Period ${fmt(1 / p.freq)} s`;
    }
    if (!s.peaks.length) {
      const tr = body.insertRow();
      tr.className = 'empty';
      const td = tr.insertCell();
      td.colSpan = 2;
      td.textContent = 'No peaks';
    }
  }

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(100, canvas.clientWidth), h = Math.max(100, canvas.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { W: w, H: h };
  }

  // Returns the plot geometry and mapping functions for the current spectrum and options.
  function layout(W, H) {
    const sp = session.spec, log = ui.xscale.value === 'log', db = ui.yscale.value === 'db';
    const [lo, hi] = freqLimits();
    const x0 = PAD.left, x1 = W - PAD.right, y0 = PAD.top, y1 = H - PAD.bottom;
    const fx = log ? f => Math.log10(f) : f => f;
    const a = fx(lo), b = fx(hi);
    const toX = f => x0 + (fx(f) - a) / (b - a) * (x1 - x0);
    const fromX = x => { const v = a + (x - x0) / (x1 - x0) * (b - a); return log ? Math.pow(10, v) : v; };

    let maxA = 0, minPos = Infinity;
    for (let k = 0; k < sp.freq.length; k++) {
      const f = sp.freq[k];
      if (f < lo || f > hi) continue;
      if (sp.amp[k] > maxA) maxA = sp.amp[k];
      if (sp.amp[k] > 0 && sp.amp[k] < minPos) minPos = sp.amp[k];
    }
    let ylo, yhi;
    if (db) {
      yhi = Math.ceil((toDb(maxA || 1) + 8) / 10) * 10;
      ylo = Math.max(Math.floor(toDb(minPos === Infinity ? 1e-30 : minPos) / 10) * 10, yhi - 140);
    } else {
      ylo = 0; yhi = (maxA || 1) * 1.12;
    }
    const val = v => (db ? toDb(v) : v);
    const toY = v => y1 - (Math.max(ylo, Math.min(yhi, val(v))) - ylo) / (yhi - ylo) * (y1 - y0);
    return { lo, hi, log, db, x0, x1, y0, y1, toX, fromX, toY, ylo, yhi };
  }

  function draw() {
    const { W, H } = resizeCanvas();
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.font = '11px Arial, Helvetica, sans-serif';
    const s = session;
    if (!s || !s.spec) return;
    const sp = s.spec, L = layout(W, H);
    const { x0, x1, y0, y1, toX, toY } = L;

    // Grid and axis labels
    ctx.strokeStyle = '#e6e6e6';
    ctx.fillStyle = '#444';
    ctx.lineWidth = 1;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    const ystep = niceStep((L.yhi - L.ylo) / Math.max(2, (y1 - y0) / 35));
    const ydec = decimalsFor(ystep);
    for (let v = Math.ceil(L.ylo / ystep) * ystep; v <= L.yhi + ystep * 1e-6; v += ystep) {
      const y = Math.round(y1 - (v - L.ylo) / (L.yhi - L.ylo) * (y1 - y0)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      ctx.fillText(L.db ? v.toFixed(ydec) : fmt(+v.toFixed(ydec + 2)), x0 - 5, y);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const xticks = [];
    if (L.log) {
      for (let e = Math.floor(Math.log10(L.lo)); Math.pow(10, e) <= L.hi; e++) {
        for (let m = 1; m < 10; m++) {
          const f = m * Math.pow(10, e);
          if (f >= L.lo && f <= L.hi) xticks.push({ f, labelled: m === 1 || m === 2 || m === 5, major: m === 1 });
        }
      }
    } else {
      const step = niceStep((L.hi - L.lo) / Math.max(2, (x1 - x0) / 80));
      for (let f = Math.ceil(L.lo / step) * step; f <= L.hi + step * 1e-6; f += step) xticks.push({ f, labelled: true });
    }
    for (const t of xticks) {
      const x = Math.round(toX(t.f)) + 0.5;
      ctx.strokeStyle = t.major ? '#cfcfcf' : '#e6e6e6';
      ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
      if (t.labelled) ctx.fillText(fmt(t.f), x, y1 + 4);
    }
    ctx.fillText('Frequency (Hz)', (x0 + x1) / 2, y1 + 20);
    ctx.save();
    ctx.translate(12, (y0 + y1) / 2); ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = 'middle';
    ctx.fillText(L.db ? `Amplitude (dB re 1 ${s.channel.units || 'unit'})` : `Amplitude (${s.channel.units || 'peak'})`, 0, 0);
    ctx.restore();
    ctx.strokeStyle = '#999';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);

    // Spectrum: max envelope per pixel column so narrow peaks are never lost.
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    ctx.strokeStyle = F.colour.colourToCss(s.channel.color);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    let col = NaN, colMax = -Infinity, started = false;
    const flush = () => {
      if (col !== col) return;
      const y = toY(colMax);
      if (started) ctx.lineTo(col, y); else { ctx.moveTo(col, y); started = true; }
    };
    for (let k = 0; k < sp.freq.length; k++) {
      const f = sp.freq[k];
      if (f < L.lo || f > L.hi) continue;
      const x = Math.round(toX(f) * 2) / 2;
      if (x !== col) { flush(); col = x; colMax = sp.amp[k]; } else if (sp.amp[k] > colMax) colMax = sp.amp[k];
    }
    flush();
    ctx.stroke();

    ctx.fillStyle = '#c00';
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    s.peaks.forEach((p, i) => {
      const x = toX(p.freq), y = toY(p.amp);
      ctx.beginPath(); ctx.moveTo(x, y - 3); ctx.lineTo(x - 4, y - 10); ctx.lineTo(x + 4, y - 10); ctx.closePath(); ctx.fill();
      ctx.fillText(String(i + 1), x, y - 11);
    });

    // Hover readout (nearest bin)
    if (s.hoverX != null && s.hoverX >= x0 && s.hoverX <= x1) {
      const f = L.fromX(s.hoverX);
      const k = Math.max(0, Math.min(sp.freq.length - 1, Math.round(f / sp.df)));
      const x = toX(sp.freq[k]), y = toY(sp.amp[k]);
      ctx.strokeStyle = '#888'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
      ctx.fillStyle = '#000';
      ctx.beginPath(); ctx.arc(x, y, 3, 0, 2 * Math.PI); ctx.fill();
      const a = sp.amp[k];
      $('spec-readout').textContent = `${fmt(sp.freq[k])} Hz \u00b7 ${fmt(a)} ${s.channel.units} \u00b7 ${toDb(a).toFixed(1)} dB` +
        (sp.freq[k] > 0 ? ` \u00b7 period ${fmt(1 / sp.freq[k])} s` : '');
    } else {
      $('spec-readout').textContent = 'Hover over the plot to read values';
    }
    ctx.restore();
  }

  function exportCsv() {
    const s = session;
    if (!s || !s.spec) return;
    const { freq, amp } = s.spec;
    const lines = [`Frequency (Hz),Amplitude (${s.channel.units}),Amplitude (dB)`];
    for (let k = 0; k < freq.length; k++) lines.push(`${freq[k]},${amp[k]},${toDb(amp[k]).toFixed(3)}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `${(s.channel.labelStr || 'channel').replace(/[\\/:*?"<>|]+/g, '_')}_spectrum.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  ui.range.addEventListener('change', () => recompute(true));
  for (const el of [ui.window, ui.size, ui.detrend]) el.addEventListener('change', () => recompute(false));
  for (const el of [ui.yscale, ui.xscale, ui.fmin, ui.fmax]) {
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => { if (session && session.spec) { updateInfo(); draw(); } });
  }
  canvas.addEventListener('pointermove', e => {
    if (!session) return;
    session.hoverX = e.clientX - canvas.getBoundingClientRect().left;
    draw();
  });
  canvas.addEventListener('pointerleave', () => { if (session) { session.hoverX = null; draw(); } });
  $('spec-csv').addEventListener('click', exportCsv);
  new ResizeObserver(() => { if (dlg.open && session) draw(); }).observe(canvas);
  dlg.addEventListener('close', () => { session = null; });

  F.spectrum = { fft, WINDOWS, extractUniform, computeSpectrum, findPeaks, open };
})(window.Fuse = window.Fuse || {});
