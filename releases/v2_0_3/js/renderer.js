// Canvas renderer: port of the CViewPort / DrawPlot / DrawGrid / DrawGridText logic.
// Performance strategy:
//  * Two stacked canvases: the base layer (grids, waveforms, axes) is only redrawn when the view or
//    data changes; cursor, measurement bars and slope live on a cheap overlay layer.
//  * Only the visible index range of each channel is visited (binary search on sample times).
//  * When there are more samples than pixels, a pre-computed min/max pyramid is used so that each
//    channel is drawn with ~2 vertices per pixel column, independent of the number of samples.
'use strict';
(function (F) {
  const { lowerBound, colour } = F;

  const AXIS_WIDTH = 52;          // horizontal space used by each displayed vertical scale at Normal text size
  const AXIS_WIDTH_PER_PX = 4;    // extra scale width per pixel of plot text size increase
  const AXIS_TICK_MARGIN = 10;    // distance from the tick marks (and zero line start) to the scale's right edge
  const TIME_BAND = 35;           // height of the time axis band at the bottom
  const FONT_FAMILY = 'Arial, Helvetica, sans-serif';
  const BASE_FONT_SIZE = 10;       // smallest (default) plot text size; bold titles are 2px larger
  const MAX_FONT_SIZE_INCREASE = 3;
  const Y_LIMIT = 1e6;
  const DEFAULT_PLOT_BACKGROUND = '#ffffff';
  const DEFAULT_TIME_GRID_COLOUR = '#eeeeee';
  const DEFAULT_SCALE_BG_OPACITY = 0.45;

  function niceStep(raw) {
    if (!(raw > 0) || !Number.isFinite(raw)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }
  function decimalsFor(step) {
    if (!(step > 0) || step >= 1) return 0;
    return Math.min(10, Math.ceil(-Math.log10(step) - 1e-9));
  }
  const clampY = y => (y > Y_LIMIT ? Y_LIMIT : y < -Y_LIMIT ? -Y_LIMIT : y);
  function clampFontSizeIncrease(n) {
    n = Math.round(Number(n));
    return n > 0 ? Math.min(MAX_FONT_SIZE_INCREASE, n) : 0;
  }

  class Renderer {
    constructor(baseCanvas, overlayCanvas) {
      this.base = baseCanvas;
      this.overlay = overlayCanvas;
      this.bctx = baseCanvas.getContext('2d', { alpha: false });
      this.octx = overlayCanvas.getContext('2d');
      this.width = 1; this.height = 1; this.dpr = 1;
      this.axes = [];               // layout of the vertical scales from the last base render
      this.lastRenderMs = 0;
      this.lastVertexCount = 0;
      this.setFontSizeIncrease(0);
    }

    setFontSizeIncrease(n) {
      const inc = clampFontSizeIncrease(n), size = BASE_FONT_SIZE + inc;
      this.fontSize = size;
      this.axisWidth = AXIS_WIDTH + AXIS_WIDTH_PER_PX * inc;
      this.axisTick = this.axisWidth - AXIS_TICK_MARGIN;
      this.font = `${size}px ${FONT_FAMILY}`;
      this.fontMedium = `bold ${size + 2}px ${FONT_FAMILY}`;
    }

    resize(w, h, dpr) {
      this.width = Math.max(8, Math.floor(w));
      this.height = Math.max(8, Math.floor(h));
      this.dpr = dpr || 1;
      for (const c of [this.base, this.overlay]) {
        c.width = Math.round(this.width * this.dpr);
        c.height = Math.round(this.height * this.dpr);
        c.style.width = this.width + 'px';
        c.style.height = this.height + 'px';
      }
    }

    // ------------------------------------------------------------------ base layer
    renderBase(state) {
      const t0 = performance.now();
      const ctx = this.bctx, W = this.width, H = this.height, vp = state.vp;
      this.setFontSizeIncrease(state.fontSizeIncrease);
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = state.plotBackground || DEFAULT_PLOT_BACKGROUND;
      ctx.fillRect(0, 0, W, H);
      this.lastVertexCount = 0;

      const hasData = !state.manager.isEmpty;
      if (hasData) this.drawTimeGrid(ctx, vp, false, state.timeGridColour);

      // Layout of the vertical scales: one column per visible numeric channel whose scale is shown.
      const axes = [], zeroLines = [];
      let offsetX = 0;
      for (const col of state.manager.collections) {
        for (const ds of col.datasets) {
          for (const ch of ds.channelList) {
            if (!ch.visible || ch.isString) continue;
            const base = H - vp.verticalPixelOffset - ch.axisOffset;
            if (ch.showScale) {
              axes.push({ ch, ds, offsetX, base });
              zeroLines.push({ x: offsetX + this.axisTick, base });
              offsetX += this.axisWidth;
            } else {
              zeroLines.push({ x: 0, base });
            }
          }
        }
      }
      this.axes = axes;

      // Zero lines
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgb(130,130,130)';
      ctx.beginPath();
      for (const z of zeroLines) {
        const y = Math.round(z.base) + 0.5;
        ctx.moveTo(z.x, y);
        ctx.lineTo(W, y);
      }
      ctx.stroke();

      // Waveforms
      ctx.lineJoin = 'round';
      for (const col of state.manager.collections) {
        for (const ds of col.datasets) {
          for (const ch of ds.channelList) {
            if (!ch.visible) continue;
            if (ch.isString) this.drawStrings(ctx, ch, ds, vp);
            else this.drawNumeric(ctx, ch, ds, vp, ch === state.selectedChannel, state.smooth);
          }
        }
      }

      for (const a of axes) this.drawScale(ctx, a, a.ch === state.selectedChannel, state.scaleBgOpacity);
      if (hasData) this.drawTimeGrid(ctx, vp, true);

      this.lastRenderMs = performance.now() - t0;
      return this.lastRenderMs;
    }

    drawNumeric(ctx, ch, ds, vp, selected, smooth) {
      const times = ds.sampleTimes;
      const n = Math.min(times.length, ch.data.length);
      if (n === 0) return;
      const W = this.width;
      const pxPerMs = W / vp.timeWindow;
      const tStart = vp.timeOffset - ch.timeShift;          // data time at x = 0
      const base = this.height - vp.verticalPixelOffset - ch.axisOffset;
      const inv = 1 / ch.vertScale, zero = ch.zero;

      let i0 = 0, i1 = n - 1;
      if (ds.monotonic) {
        i0 = Math.max(0, lowerBound(times, tStart, n) - 1);
        i1 = Math.min(n - 1, lowerBound(times, tStart + vp.timeWindow, n));
      }
      if (i1 < i0) return;
      const count = i1 - i0 + 1;
      const samplesPerPixel = count / W;

      ctx.strokeStyle = colour.colourToCss(ch.color);
      ctx.lineWidth = selected ? 2 : 1;
      ctx.beginPath();
      let vertices = 0;

      if (samplesPerPixel <= 2 || !ds.monotonic) {
        // Direct polyline; NaN values break the line.
        const d = ch.data;
        let pen = false;
        for (let i = i0; i <= i1; i++) {
          const v = d[i];
          if (v !== v) { pen = false; continue; }
          let x = (times[i] - tStart) * pxPerMs;
          let y = clampY(base - (v - zero) * inv);
          if (!smooth) { x = Math.round(x) + 0.5; y = Math.round(y) + 0.5; }
          if (pen) ctx.lineTo(x, y); else { ctx.moveTo(x, y); pen = true; }
          vertices++;
        }
      } else {
        // Min/max envelope per pixel column using the coarsest pyramid level that still has
        // at least two buckets per pixel.
        let mins = ch.data, maxs = ch.data, bucket = 1;
        for (const lvl of ch.getPyramid()) {
          if (lvl.bucket * 2 <= samplesPerPixel) { mins = lvl.min; maxs = lvl.max; bucket = lvl.bucket; }
          else break;
        }
        const j0 = Math.floor(i0 / bucket), j1 = Math.floor(i1 / bucket);
        let colX = NaN, lo = Infinity, hi = -Infinity, pen = false, lastY = 0;
        const flush = () => {
          if (lo <= hi) {
            const x = colX + 0.5;
            const yHi = clampY(base - (hi - zero) * inv), yLo = clampY(base - (lo - zero) * inv);
            if (!pen) { ctx.moveTo(x, yHi); ctx.lineTo(x, yLo); lastY = yLo; pen = true; }
            else if (Math.abs(lastY - yHi) <= Math.abs(lastY - yLo)) { ctx.lineTo(x, yHi); ctx.lineTo(x, yLo); lastY = yLo; }
            else { ctx.lineTo(x, yLo); ctx.lineTo(x, yHi); lastY = yHi; }
            vertices += 2;
          } else pen = false;
        };
        for (let j = j0; j <= j1; j++) {
          const c = Math.floor((times[j * bucket] - tStart) * pxPerMs);
          if (c !== colX) {
            if (colX === colX) flush();
            colX = c; lo = Infinity; hi = -Infinity;
          }
          const a = mins[j], b = maxs[j];
          if (a < lo) lo = a;
          if (b > hi) hi = b;
        }
        if (colX === colX) flush();
      }
      ctx.stroke();
      this.lastVertexCount += vertices;
    }

    drawStrings(ctx, ch, ds, vp) {
      const times = ds.sampleTimes, H = this.height;
      const n = Math.min(times.length, ch.strings.length);
      const msPerPx = vp.timeWindow / this.width;
      const tStart = vp.timeOffset - ch.timeShift;
      let i0 = 0, i1 = n - 1;
      if (ds.monotonic) {
        i0 = Math.max(0, lowerBound(times, tStart - 20 * msPerPx, n));
        i1 = Math.min(n - 1, lowerBound(times, tStart + vp.timeWindow, n));
      }
      const css = colour.colourToCss(ch.color);
      ctx.save();
      ctx.strokeStyle = css;
      ctx.fillStyle = css;
      ctx.lineWidth = 1;
      ctx.setLineDash([1, 2]);
      ctx.font = this.font;
      ctx.textBaseline = 'bottom';
      for (let i = i0; i <= i1; i++) {
        const x = Math.round((times[i] - tStart) / msPerPx) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, H - 30);
        ctx.stroke();
        ctx.save();
        ctx.translate(x, H - 50);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(ch.strings[i], 0, -2);
        ctx.restore();
      }
      ctx.restore();
    }

    // Vertical scale for one channel (DrawGridText).
    drawScale(ctx, a, selected, bgOpacity = DEFAULT_SCALE_BG_OPACITY) {
      const { ch, offsetX, base } = a;
      const H = this.height, plotBottom = H - TIME_BAND;
      const css = colour.colourToCss(ch.color);
      const conv = ch.conversion || 1;

      ctx.fillStyle = `rgba(255,255,255,${bgOpacity})`;
      const tick = offsetX + this.axisTick;
      ctx.fillRect(offsetX, 0, this.axisWidth, plotBottom);

      const step = niceStep(25 * ch.vertScale);       // at least 25px between labels
      const dec = Math.max(ch.decimal, decimalsFor(step * Math.abs(conv)));
      const kTop = Math.floor(base * ch.vertScale / step);
      const kBot = Math.ceil((base - plotBottom) * ch.vertScale / step);

      ctx.strokeStyle = css;
      ctx.fillStyle = css;
      ctx.lineWidth = 1;
      ctx.font = this.font;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.beginPath();
      if (kTop - kBot < 400) {
        for (let k = kBot; k <= kTop; k++) {
          const y = Math.round(base - k * step / ch.vertScale) + 0.5;
          ctx.moveTo(tick, y);
          ctx.lineTo(tick + 5, y);
          if (y > 6 && y < plotBottom - 4) ctx.fillText((k * step * conv).toFixed(dec), tick - 1, y);
        }
      }
      ctx.stroke();

      const filtered = ch.properties.get('filter') ? ' - Filtered' : '';
      const unitsSuffix = `(${ch.units})`;
      const text = (ch.labelStr.endsWith(unitsSuffix) ? ch.labelStr : `${ch.labelStr} ${unitsSuffix}`) + filtered;
      ctx.save();
      ctx.translate(offsetX + 3, plotBottom / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = selected ? this.fontMedium : this.font;
      ctx.fillText(text, 0, 0, plotBottom - 10);
      ctx.restore();
      ctx.textAlign = 'left';
    }

    // Time grid: faint vertical lines behind the plots, labelled ticks in the bottom band on top.
    drawTimeGrid(ctx, vp, foreground, gridColour) {
      const W = this.width, H = this.height;
      const msPerPx = vp.timeWindow / W;
      const step = niceStep(80 * msPerPx);
      const k0 = Math.floor(vp.timeOffset / step), k1 = Math.ceil((vp.timeOffset + vp.timeWindow) / step);
      if (k1 - k0 > 1000) return;

      if (!foreground) {
        ctx.strokeStyle = gridColour || DEFAULT_TIME_GRID_COLOUR;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let k = k0; k <= k1; k++) {
          const x = Math.round((k * step - vp.timeOffset) / msPerPx) + 0.5;
          ctx.moveTo(x, 0); ctx.lineTo(x, H - TIME_BAND);
        }
        ctx.stroke();
        return;
      }

      ctx.fillStyle = '#fff';
      ctx.fillRect(0, H - TIME_BAND, W, TIME_BAND);
      ctx.strokeStyle = 'rgb(200,200,200)';
      ctx.beginPath();
      ctx.moveTo(0, H - TIME_BAND + 0.5); ctx.lineTo(W, H - TIME_BAND + 0.5);
      ctx.stroke();

      const dec = decimalsFor(step / 1000);
      ctx.strokeStyle = 'rgb(120,120,120)';
      ctx.fillStyle = '#000';
      ctx.font = this.font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.beginPath();
      for (let k = k0; k <= k1; k++) {
        const t = k * step;
        const x = Math.round((t - vp.timeOffset) / msPerPx) + 0.5;
        ctx.moveTo(x, k === 0 ? 0 : H - TIME_BAND - 5);
        ctx.lineTo(x, H - TIME_BAND + 4);
        ctx.fillText((t / 1000).toFixed(dec), x, H - TIME_BAND + 6);
      }
      ctx.stroke();
      ctx.font = this.fontMedium;
      ctx.fillText('Time (s)', W / 2, H - 16);
      ctx.textAlign = 'left';
    }

    // ------------------------------------------------------------------ overlay layer
    renderOverlay(state) {
      const ctx = this.octx, W = this.width, H = this.height, vp = state.vp, m = state.measure;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const msPerPx = vp.timeWindow / W;
      const toX = t => Math.round((t - vp.timeOffset) / msPerPx) + 0.5;
      const fs = this.fontSize, lineH = fs + 4;
      ctx.font = this.font;
      // Labels are centred on the cap/digit height, which 'top'/'middle' baselines don't do.
      ctx.textBaseline = 'alphabetic';
      const capH = ctx.measureText('0').actualBoundingBoxAscent || fs * 0.72;
      const box = { h: fs + 3, capH };
      ctx.textAlign = 'left';
      ctx.lineWidth = 1;

      if (m.showBars) {
        const xs = toX(m.startTime), xe = toX(m.endTime);
        line(ctx, 'rgb(255,0,0)', xs, 0, xs, H);
        line(ctx, 'rgb(0,170,0)', xe, 0, xe, H);
        label(ctx, `${(m.startTime / 1000).toFixed(3)} s`, xs + 5, 30, box);
        label(ctx, `${(m.endTime / 1000).toFixed(3)} s`, xe + 5, 30, box);
        label(ctx, `Delta: ${((m.endTime - m.startTime) / 1000).toFixed(3)} s`, xe + 5, 30 + lineH, box);
      }

      if (m.showSlope && state.selectedChannel && !state.selectedChannel.isString) {
        const ch = state.selectedChannel, ds = ch.parent;
        const info = ch.getMeasureInfo(ds.sampleTimes, m.startTime, m.endTime);
        if (info) {
          const base = H - vp.verticalPixelOffset - ch.axisOffset;
          const y = v => clampY(base - (v - ch.zero) / ch.vertScale);
          const x1 = toX(info.time1), x2 = toX(info.time2), y1 = y(info.value1), y2 = y(info.value2);
          ctx.strokeStyle = 'rgb(255,0,255)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
          ctx.moveTo(x1, y1 - 5); ctx.lineTo(x1, y1 + 5);
          ctx.moveTo(x2, y2 - 5); ctx.lineTo(x2, y2 + 5);
          ctx.stroke();
          ctx.lineWidth = 1;
          const conv = ch.conversion || 1;
          const dec = Math.max(2, ch.decimal);
          label(ctx, `Slope: ${(info.slope * conv).toFixed(2)} ${ch.units} / s`, toX(m.endTime) + 5, 30 + 2 * lineH, box, 'rgb(160,0,160)');
          // Show zero-corrected values so they agree with the vertical scale and cursor readout.
          const v1 = (info.value1 - ch.zero) * conv, v2 = (info.value2 - ch.zero) * conv;
          label(ctx, `${v1.toFixed(dec)} \u2192 ${v2.toFixed(dec)} ${ch.units}`, toX(m.endTime) + 5, 30 + 3 * lineH, box, 'rgb(160,0,160)');
        }
      }

      const c = state.cursor;
      if (m.showCrossCursor && c.inside) {
        line(ctx, 'rgb(180,180,180)', Math.round(c.x) + 0.5, 0, Math.round(c.x) + 0.5, H - 30);
        line(ctx, 'rgb(180,180,180)', 0, Math.round(c.y) + 0.5, W, Math.round(c.y) + 0.5);
        label(ctx, `${(state.cursorTime / 1000).toFixed(3)} s`, c.x + 3, H - 52, box);

        ctx.textAlign = 'right';
        const boxW = this.axisTick + 3;
        for (const a of this.axes) {
          const ch = a.ch;
          // Zero-corrected value (raw value - ch.zero), matching the vertical scale labels.
          const v = (a.base - c.y) * ch.vertScale * (ch.conversion || 1);
          const dec = Math.max(ch.decimal, decimalsFor(niceStep(25 * ch.vertScale) * Math.abs(ch.conversion || 1)));
          ctx.fillStyle = '#fff';
          ctx.fillRect(a.offsetX + 1, c.y - lineH / 2, boxW, lineH);
          ctx.strokeStyle = 'rgb(180,180,180)';
          ctx.strokeRect(a.offsetX + 1.5, Math.round(c.y - lineH / 2) + 0.5, boxW, lineH);
          ctx.fillStyle = '#000';
          ctx.fillText(v.toFixed(dec), a.offsetX + boxW - 1, c.y + capH / 2, boxW - 3);
        }
        ctx.textAlign = 'left';
      }
    }
  }

  function line(ctx, css, x1, y1, x2, y2) {
    ctx.strokeStyle = css;
    ctx.beginPath();
    ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  // Draws text on a white box whose top is at y - 1; the text baseline must be 'alphabetic'.
  function label(ctx, text, x, y, box, css = '#000') {
    const w = ctx.measureText(text).width, top = y - 1;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillRect(x - 2, top, w + 4, box.h);
    ctx.fillStyle = css;
    ctx.fillText(text, x, top + (box.h + box.capH) / 2);
  }

  F.Renderer = Renderer;
  F.TIME_BAND = TIME_BAND;
  F.DEFAULT_PLOT_BACKGROUND = DEFAULT_PLOT_BACKGROUND;
  F.DEFAULT_TIME_GRID_COLOUR = DEFAULT_TIME_GRID_COLOUR;
  F.DEFAULT_SCALE_BG_OPACITY = DEFAULT_SCALE_BG_OPACITY;
  F.MAX_FONT_SIZE_INCREASE = MAX_FONT_SIZE_INCREASE;
  F.clampFontSizeIncrease = clampFontSizeIncrease;
  F.niceStep = niceStep;
  F.decimalsFor = decimalsFor;
})(window.Fuse = window.Fuse || {});
