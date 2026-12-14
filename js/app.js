// Application controller: port of CFuseView / CFuseDoc / CMainFrame behaviour.
'use strict';
(function (F) {
  const $ = id => document.getElementById(id);
  const { colour } = F;

  const MIN_TIME_WINDOW = 0.5;      // ms
  const MAX_TIME_WINDOW = 1e9;      // ms
  const LS_OPTIONS = 'fuse.options';
  const LS_READER = 'fuse.lastReader';
  const isHexColour = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

  // ------------------------------------------------------------------ state
  const state = {
    manager: new F.DataManager(),
    vp: { timeWindow: 10000, timeOffset: 0, verticalPixelOffset: 0 },
    measure: { startTime: 0, endTime: 0, showBars: false, showCrossCursor: false, showSlope: false },
    cursor: { x: 0, y: 0, inside: false },
    cursorTime: 0,
    selection: null,
    selectedChannel: null,
    editMode: 'normal',
    savedScale: 1.0,
    smooth: true,
    wheelUpZoomsIn: true,
    plotBackground: F.DEFAULT_PLOT_BACKGROUND,
    timeGridColour: F.DEFAULT_TIME_GRID_COLOUR,
    scaleBgOpacity: F.DEFAULT_SCALE_BG_OPACITY,
    fontSizeIncrease: 0,
    fileName: '',
    fileHandle: null,
    dirty: false
  };

  try {
    const o = JSON.parse(localStorage.getItem(LS_OPTIONS) || '{}');
    if (typeof o.smooth === 'boolean') state.smooth = o.smooth;
    if (typeof o.wheelUpZoomsIn === 'boolean') state.wheelUpZoomsIn = o.wheelUpZoomsIn;
    if (isHexColour(o.plotBackground)) state.plotBackground = o.plotBackground;
    if (isHexColour(o.timeGridColour)) state.timeGridColour = o.timeGridColour;
    if (typeof o.scaleBgOpacity === 'number' && o.scaleBgOpacity >= 0 && o.scaleBgOpacity <= 1) state.scaleBgOpacity = o.scaleBgOpacity;
        if (typeof o.fontSizeIncrease === 'number') state.fontSizeIncrease = F.clampFontSizeIncrease(o.fontSizeIncrease);
  } catch (e) { /* ignore corrupt settings */ }

  const plotArea = $('plot-area');
  const overlay = $('plot-overlay');
  const renderer = new F.Renderer($('plot-base'), overlay);

  // ------------------------------------------------------------------ rendering
  let rafId = 0, needBase = true;
  function requestRender(base = true) {
    if (base) needBase = true;
    if (!rafId) rafId = requestAnimationFrame(frame);
  }
  function frame() {
    rafId = 0;
    if (needBase) { renderer.renderBase(state); needBase = false; }
    renderer.renderOverlay(state);
    updateStatus();
  }
  function viewportHeightForScaling() { return Math.round(renderer.height * 0.8); }

  new ResizeObserver(() => {
    renderer.resize(plotArea.clientWidth, plotArea.clientHeight, window.devicePixelRatio || 1);
    requestRender();
  }).observe(plotArea);

  // ------------------------------------------------------------------ status bar / title
  const MODE_NAMES = { normal: 'Normal', scale: 'Scale', zero: 'Zero', timeshift: 'Time Shift', axis: 'Axis' };
  const MODE_STYLES = {
    scale: { color: '#2f6fca', letter: 'S' },
    zero: { color: '#2e9a4a', letter: 'Z' },
    timeshift: { color: '#d9480f', letter: 'T' },
    axis: { color: '#8e44ad', letter: 'A' }
  };
  // Crosshair with a coloured mode letter, hotspot at the crosshair centre.
  function modeCursor({ color, letter }) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">` +
      `<path d="M9 1v16M1 9h16" stroke="#fff" stroke-width="3"/>` +
      `<path d="M9 1v16M1 9h16" stroke="#000" stroke-width="1"/>` +
      `<circle cx="22" cy="22" r="9" fill="${color}" stroke="#fff" stroke-width="1.5"/>` +
      `<text x="22" y="26.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" font-weight="bold" fill="#fff">${letter}</text>` +
      `</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 9 9, crosshair`;
  }
  function applyModeIndicators() {
    const style = MODE_STYLES[state.editMode];
    const root = document.documentElement.style;
    document.body.dataset.editMode = state.editMode;
    if (style) {
      root.setProperty('--mode-color', style.color);
      root.setProperty('--mode-cursor', modeCursor(style));
    } else {
      root.removeProperty('--mode-color');
      root.removeProperty('--mode-cursor');
    }
  }
  function updateStatus() {
    const m = state.manager;
    const channels = m.channels();
    $('st-mode').textContent = `Mode: ${MODE_NAMES[state.editMode]}`;
    $('st-data').textContent = `${m.collections.length} collection(s), ${channels.length} channel(s), ${m.totalPoints().toLocaleString()} points`;
    $('st-render').textContent = `Render: ${renderer.lastRenderMs.toFixed(1)} ms (${renderer.lastVertexCount.toLocaleString()} vertices)`;
    $('st-cursor').textContent = state.cursor.inside ? `t = ${(state.cursorTime / 1000).toFixed(3)} s` : '';
    $('empty-hint').style.display = m.isEmpty ? '' : 'none';
  }
  function updateTitle() {
    const name = `${state.fileName || 'Untitled'}${state.dirty ? ' *' : ''}`;
    document.title = `${name} - Fuse`;
    $('doc-name').textContent = name;
    $('doc-name').title = name;
  }
  function markDirty() { if (!state.dirty) { state.dirty = true; updateTitle(); } }

  function updateToolbar() {
    $('mode-select').value = state.editMode;
    applyModeIndicators();
    const checks = { cross: state.measure.showCrossCursor, bars: state.measure.showBars, slope: state.measure.showSlope };
    for (const [cmd, on] of Object.entries(checks)) {
      document.querySelector(`[data-cmd="${cmd}"]`).setAttribute('aria-checked', String(on));
    }
    $('btn-clone').disabled = !(state.selection && state.selection.kind === 'channel');
    $('btn-fft').disabled = !(state.selectedChannel && !state.selectedChannel.isString);
    $('btn-delete').disabled = !state.selection;
    updateUndoUi();
  }

  // ------------------------------------------------------------------ undo / redo
  // Each entry is a snapshot of the document structure and of every item's display settings. The
  // sample arrays are shared by reference (they are never modified in place), so snapshots are cheap.
  const UNDO_LIMIT = 100;
  const MERGE_MS = 1000;
  const undoHistory = { undo: [], redo: [] };
  const CHANNEL_FIELDS = ['type', 'data', 'strings', 'minValue', 'maxValue', 'labelStr', 'units', 'vertScale',
    'timeShift', 'zero', 'axisOffset', 'visible', 'conversion', 'decimal', 'showScale', 'nodeGraph'];

  function snapshot() {
    return {
      selection: state.selection,
      collections: state.manager.collections.map(col => ({
        obj: col, props: col.properties.clone(), visible: col.visible,
        datasets: col.datasets.map(ds => ({
          obj: ds, props: ds.properties.clone(), visible: ds.visible,
          sampleTimes: ds.sampleTimes, monotonic: ds.monotonic,
          channels: ds.channelList.map(ch => {
            const s = { obj: ch, props: ch.properties.clone(), color: ch.color.slice() };
            for (const f of CHANNEL_FIELDS) s[f] = ch[f];
            return s;
          })
        }))
      }))
    };
  }

  function restoreSnapshot(snap) {
    const m = state.manager;
    m.collections = snap.collections.map(c => {
      const col = c.obj;
      col.parent = m;
      col.properties = c.props.clone();
      col.visible = c.visible;
      col.datasets = c.datasets.map(d => {
        const ds = d.obj;
        ds.parent = col;
        ds.properties = d.props.clone();
        ds.visible = d.visible;
        ds.interpretProperties();
        ds.sampleTimes = d.sampleTimes;
        ds.monotonic = d.monotonic;
        ds.channelList = d.channels.map(s => {
          const ch = s.obj;
          if (ch.data !== s.data) ch.invalidate();
          for (const f of CHANNEL_FIELDS) ch[f] = s[f];
          ch.color = s.color.slice();
          ch.properties = s.props.clone();
          ch.parent = ds;
          return ch;
        });
        return ds;
      });
      return col;
    });
  }

  // Call before changing the document. Changes with the same mergeKey made in quick succession
  // (dragging the colour picker, Shift+wheel steps) are undone together.
  function checkpoint(label, mergeKey = null) {
    const now = performance.now();
    const top = undoHistory.undo[undoHistory.undo.length - 1];
    if (mergeKey && top && top.mergeKey === mergeKey && now - top.time < MERGE_MS) {
      top.time = now;
      return;
    }
    pushUndo({ label, mergeKey, time: now, snap: snapshot() });
  }
  function pushUndo(entry) {
    undoHistory.undo.push(entry);
    if (undoHistory.undo.length > UNDO_LIMIT) undoHistory.undo.shift();
    undoHistory.redo.length = 0;
    updateUndoUi();
  }
  function clearHistory() {
    undoHistory.undo.length = 0;
    undoHistory.redo.length = 0;
    updateUndoUi();
  }

  function stepHistory(from, to) {
    const entry = from.pop();
    if (!entry) return;
    to.push({ label: entry.label, mergeKey: null, time: 0, snap: snapshot() });
    restoreSnapshot(entry.snap);
    buildTree();
    const sel = entry.snap.selection;
    select(sel && nodeById.has(sel.id) ? sel : null);
    markDirty();
    requestRender();
  }
  function undo() { stepHistory(undoHistory.undo, undoHistory.redo); }
  function redo() { stepHistory(undoHistory.redo, undoHistory.undo); }

  function updateUndoUi() {
    const u = undoHistory.undo[undoHistory.undo.length - 1], r = undoHistory.redo[undoHistory.redo.length - 1];
    for (const [cmd, entry, verb] of [['undo', u, 'Undo'], ['redo', r, 'Redo']]) {
      const text = entry ? `${verb} ${entry.label}` : verb;
      document.querySelectorAll(`[data-cmd="${cmd}"]`).forEach(b => {
        b.disabled = !entry;
        const lab = b.querySelector('.cmd-label');
        if (lab) lab.textContent = text;
        b.title = entry ? text : `Nothing to ${verb.toLowerCase()}`;
      });
    }
  }

  // ------------------------------------------------------------------ busy indicator
  function showBusy(text) { $('busy-text').textContent = text; $('busy').hidden = false; }
  function hideBusy() { $('busy').hidden = true; }
  const nextPaint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

  // ------------------------------------------------------------------ tree (collections / datasets / channels)
  const nodeById = new Map();
  const collapsed = new Set();

  function buildTree() {
    const tree = $('tree');
    tree.textContent = '';
    nodeById.clear();
    const root = document.createElement('ul');
    for (const col of state.manager.collections) root.appendChild(treeItem(col));
    tree.appendChild(root);
    if (state.selection && !nodeById.has(state.selection.id)) select(null);
    else highlightSelection();
  }

  function treeItem(obj) {
    const li = document.createElement('li');
    const kids = obj.children();
    if (collapsed.has(obj.id)) li.classList.add('collapsed');
    const node = document.createElement('div');
    node.className = 'node';
    node.dataset.id = obj.id;

    const tw = document.createElement('span');
    tw.className = 'twisty';
    tw.textContent = kids.length ? (collapsed.has(obj.id) ? '\u25B8' : '\u25BE') : '';
    tw.addEventListener('click', e => {
      e.stopPropagation();
      if (!kids.length) return;
      if (collapsed.has(obj.id)) collapsed.delete(obj.id); else collapsed.add(obj.id);
      li.classList.toggle('collapsed');
      tw.textContent = collapsed.has(obj.id) ? '\u25B8' : '\u25BE';
    });
    node.appendChild(tw);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = obj.visible;
    cb.title = 'Show / hide';
    cb.addEventListener('click', e => e.stopPropagation());
    cb.addEventListener('change', () => {
      checkpoint(cb.checked ? 'Show' : 'Hide');
      obj.setVisibility(cb.checked);
      syncVisibility();
      if (state.selection) refreshProps();
      markDirty();
      requestRender();
    });
    node.appendChild(cb);

    // Vertical scale toggle (numeric channels, or containers of them).
    let sc = null;
    if (obj.scaleState()) {
      sc = document.createElement('button');
      sc.type = 'button';
      sc.className = 'scale-toggle';
      sc.innerHTML = '<svg viewBox="0 0 12 12" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3.2" y="0.7" width="5.6" height="10.6" rx="0.6"/><path d="M3.2 3.3h2.8M3.2 6h1.6M3.2 8.7h2.8"/></svg>';
      sc.addEventListener('click', e => {
        e.stopPropagation();
        const show = obj.scaleState() !== 'on';
        checkpoint(show ? 'Show Scale' : 'Hide Scale');
        obj.setShowScale(show);
        syncScaleToggles();
        if (state.selection) refreshProps();
        markDirty();
        requestRender();
      });
      node.appendChild(sc);
    }
    if (obj.kind === 'channel') {
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = colour.colourToCss(obj.color);
      node.appendChild(sw);
    }
    const lab = document.createElement('span');
    lab.className = 'label';
    lab.textContent = obj.label || '(unnamed)';
    lab.title = lab.textContent;
    node.appendChild(lab);
    if (obj.kind === 'channel') {
      const cnt = document.createElement('span');
      cnt.className = 'count';
      cnt.textContent = obj.length.toLocaleString();
      node.appendChild(cnt);
    }
    node.addEventListener('click', () => select(obj));
    li.appendChild(node);
    nodeById.set(obj.id, { obj, node, cb, sc });
    updateScaleToggle(obj, sc);

    if (kids.length) {
      const ul = document.createElement('ul');
      for (const k of kids) ul.appendChild(treeItem(k));
      li.appendChild(ul);
    }
    return li;
  }

  function syncVisibility() {
    for (const { obj, cb } of nodeById.values()) cb.checked = obj.visible;
  }
  function updateScaleToggle(obj, sc) {
    if (!sc) return;
    const s = obj.scaleState();
    sc.dataset.state = s;
    sc.setAttribute('aria-pressed', s === 'on' ? 'true' : s === 'mixed' ? 'mixed' : 'false');
    const what = obj.kind === 'channel' ? 'vertical scale' : 'vertical scales of all channels';
    sc.title = (s === 'on' ? 'Hide ' : 'Show ') + what;
  }
  function syncScaleToggles() {
    for (const { obj, sc } of nodeById.values()) updateScaleToggle(obj, sc);
  }
  function refreshTreeNode(obj) {
    const e = nodeById.get(obj.id);
    if (!e) return;
    const lab = e.node.querySelector('.label');
    lab.textContent = obj.label || '(unnamed)';
    lab.title = lab.textContent;
    const sw = e.node.querySelector('.swatch');
    if (sw) sw.style.background = colour.colourToCss(obj.color);
    e.cb.checked = obj.visible;
    syncScaleToggles();
  }
  function highlightSelection() {
    for (const { obj, node } of nodeById.values()) node.classList.toggle('selected', obj === state.selection);
  }

  function select(obj) {
    state.selection = obj;
    state.selectedChannel = obj && obj.kind === 'channel' ? obj : null;
    highlightSelection();
    refreshProps();
    updateToolbar();
    requestRender();
  }

  // ------------------------------------------------------------------ property list
  function refreshProps() {
    const body = $('props').tBodies[0];
    body.textContent = '';
    const obj = state.selection;
    if (!obj) return;
    if (obj.kind === 'channel') obj.updateProperties();
    for (const p of obj.properties.list) {
      const tr = document.createElement('tr');
      const tdN = document.createElement('td');
      tdN.className = 'name';
      tdN.textContent = p.name;
      tdN.title = p.name;
      const tdV = document.createElement('td');
      tdV.className = 'value';
      const input = document.createElement('input');
      input.type = 'text';
      input.value = p.value;
      input.spellcheck = false;
      input.addEventListener('change', () => applyProperty(obj, p, input.value));
      input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') { input.value = p.value; input.blur(); } });

      if (p.name.toLowerCase() === 'color' && obj.kind === 'channel') {
        const wrap = document.createElement('div');
        wrap.className = 'colour-cell';
        const ci = document.createElement('input');
        ci.type = 'color';
        ci.value = colour.colourToHex(obj.color);
        ci.addEventListener('input', () => {
          const c = colour.hexToColour(ci.value);
          input.value = colour.colourToStr(c);
          applyProperty(obj, p, input.value, false);
        });
        ci.addEventListener('change', () => refreshProps());
        wrap.append(ci, input);
        tdV.appendChild(wrap);
      } else {
        tdV.appendChild(input);
      }
      tr.append(tdN, tdV);
      body.appendChild(tr);
    }
  }

  function applyProperty(obj, prop, value, rebuild = true) {
    if (prop.value === value) return;
    checkpoint(`Edit ${prop.name}`, `prop:${obj.id}:${prop.name.toLowerCase()}`);
    prop.value = value;
    if (obj.kind === 'channel') obj.interpretProperties();
    else if (obj.kind === 'dataset') obj.interpretProperties();
    refreshTreeNode(obj);
    markDirty();
    if (rebuild) refreshProps();
    requestRender();
  }

  function afterEdit() {
    if (state.selection) for (const ch of state.selection.channels()) ch.updateProperties();
    refreshProps();
    markDirty();
  }

  // ------------------------------------------------------------------ view operations
  function msPerPixel() { return state.vp.timeWindow / renderer.width; }
  function timeAt(x) { return state.vp.timeOffset + x * msPerPixel(); }

  function zoomTime(multiplier, x = renderer.width / 2) {
    const vp = state.vp;
    const pos = x / renderer.width;
    const orig = vp.timeWindow;
    vp.timeWindow = Math.min(MAX_TIME_WINDOW, Math.max(MIN_TIME_WINDOW, vp.timeWindow * multiplier));
    vp.timeOffset += orig * pos - vp.timeWindow * pos;
    requestRender();
  }

  function fitTime(obj) {
    const max = obj ? obj.getMaxTime() : state.manager.getMaxTime();
    if (!(max > 0)) return;
    state.vp.timeWindow = Math.max(MIN_TIME_WINDOW, max * 1.1);
    state.vp.verticalPixelOffset = 60;
    state.vp.timeOffset = -state.vp.timeWindow / 10;
    requestRender();
  }

  function setMode(mode) {
    state.editMode = (state.editMode === mode && mode !== 'normal') ? 'normal' : mode;
    updateToolbar();
    updateStatus();
  }

  // ------------------------------------------------------------------ commands
  const commands = {
    new: newDocument,
    open: openDocument,
    clearRecent: () => F.recent.clear().then(refreshRecent),
    save: () => saveDocument(false),
    saveAs: () => saveDocument(true),
    saveView,
    addData: () => openAddDialog(),
    cross() { state.measure.showCrossCursor = !state.measure.showCrossCursor; updateToolbar(); requestRender(false); },
    bars() { state.measure.showBars = !state.measure.showBars; updateToolbar(); requestRender(false); },
    slope() {
      state.measure.showSlope = !state.measure.showSlope;
      if (state.measure.showSlope && !state.measure.showBars) state.measure.showBars = true;
      updateToolbar(); requestRender(false);
    },
    scaleToFit() {
      const targets = state.selection ? [state.selection] : state.manager.collections;
      if (!targets.length) return;
      checkpoint('Scale Selected');
      for (const t of targets) t.autoScaleData(viewportHeightForScaling());
      state.vp.verticalPixelOffset = 60;
      state.vp.timeOffset = -state.vp.timeWindow / 10;
      afterEdit();
      requestRender();
    },
    scaleToFitTime() { fitTime(state.selection); },
    storeScale() {
      if (!state.selection) return;
      state.savedScale = state.selection.getScale();
    },
    matchScale() {
      if (!state.selection) return;
      checkpoint('Match Scale');
      state.selection.setScale(state.savedScale);
      afterEdit();
      requestRender();
    },
    options: openOptions,
    help: () => $('dlg-help').showModal(),
    // Named target reuses one guide tab; no 'noopener' so the guide can return focus to this tab.
    guide: () => { const w = window.open('help.html', 'fuse-help'); if (w) w.focus(); },
    versions: () => $('dlg-versions').showModal(),
    about: () => $('dlg-about').showModal(),
    clone: openCloneDialog,
    spectrum: openSpectrum,
    videoOverlay: () => F.videoOverlay.open(),
    signalGenerator: () => F.siggen.open(),
    delete: deleteSelection,
    undo,
    redo
  };

  F.videoOverlay.init({
    manager: () => state.manager,
    markDirty,
    fileName: () => state.fileName,
    ranges() {
      const m = state.measure, vp = state.vp;
      let lo = Infinity, hi = -Infinity;
      for (const ch of state.manager.channels()) {
        const t = ch.parent.sampleTimes;
        if (!Math.min(t.length, ch.length)) continue;
        lo = Math.min(lo, t[0] + ch.timeShift);
        hi = Math.max(hi, ch.parent.getMaxTime() + ch.timeShift);
      }
      return {
        all: lo <= hi ? [lo, hi] : [0, 0],
        view: [vp.timeOffset, vp.timeOffset + vp.timeWindow],
        bars: m.showBars && m.startTime !== m.endTime ? [m.startTime, m.endTime] : null
      };
    }
  });

  F.siggen.init({
    manager: () => state.manager,
    selectedChannel: () => state.selectedChannel,
    viewportHeight: viewportHeightForScaling,
    checkpoint,
    commit(ch) {
      buildTree();
      select(ch);
      markDirty();
      // Bring the new signal into view when it is the only data or lies outside the visible window.
      const t = ch.parent.sampleTimes, vp = state.vp;
      const a = t[0] + ch.timeShift, b = ch.parent.getMaxTime() + ch.timeShift;
      if (state.manager.channels().length === 1 || b < vp.timeOffset || a > vp.timeOffset + vp.timeWindow) fitTime(null);
      requestRender();
    },
    ranges() {
      const m = state.measure, vp = state.vp;
      return {
        view: [vp.timeOffset, vp.timeOffset + vp.timeWindow],
        bars: m.showBars && m.startTime !== m.endTime ? [m.startTime, m.endTime] : null
      };
    }
  });

  function openSpectrum() {
    const ch = state.selectedChannel;
    if (!ch || ch.isString) return;
    const m = state.measure, vp = state.vp;
    const hasBars = m.showBars && m.startTime !== m.endTime;
    F.spectrum.open(ch, {
      view: [vp.timeOffset, vp.timeOffset + vp.timeWindow],
      bars: hasBars ? [m.startTime, m.endTime] : null,
      all: [-Infinity, Infinity],
      preferBars: hasBars
    });
  }

  document.querySelectorAll('[data-cmd]').forEach(btn => {
    btn.addEventListener('click', () => {
      closeMenus();
      const fn = commands[btn.dataset.cmd];
      if (fn) fn(btn);
      btn.blur();
    });
  });

  // Exclusive edit mode combo box. Blur afterwards so single-key shortcuts work again.
  $('mode-select').addEventListener('change', e => { setMode(e.target.value); e.target.blur(); });

  // ------------------------------------------------------------------ drop-down menus
  const menuButtons = [...document.querySelectorAll('.menu-button')];
  let openMenuButton = null;
  const menuItems = mb => [...mb.nextElementSibling.querySelectorAll('button:not(:disabled)')];

  function openMenu(mb, focusItem) {
    if (openMenuButton && openMenuButton !== mb) openMenuButton.setAttribute('aria-expanded', 'false');
    mb.setAttribute('aria-expanded', 'true');
    openMenuButton = mb;
    if (focusItem) { const items = menuItems(mb); (focusItem === 'last' ? items[items.length - 1] : items[0])?.focus(); }
  }
  function closeMenus(refocus) {
    if (!openMenuButton) return;
    const mb = openMenuButton;
    mb.setAttribute('aria-expanded', 'false');
    openMenuButton = null;
    if (refocus) mb.focus();
  }

  for (const mb of menuButtons) {
    mb.addEventListener('click', () => {
      if (openMenuButton === mb) closeMenus(); else openMenu(mb);
    });
    // Like a desktop menu bar: once one menu is open, hovering another switches to it.
    mb.addEventListener('pointerenter', () => { if (openMenuButton && openMenuButton !== mb) openMenu(mb); });
  }
  document.addEventListener('pointerdown', e => {
    if (openMenuButton && !e.target.closest('.menu')) closeMenus();
  });
  $('toolbar').addEventListener('keydown', e => {
    const menu = e.target.closest('.menu');
    if (!menu) return;
    const mb = menu.querySelector('.menu-button');
    const items = menuItems(mb);
    const idx = items.indexOf(e.target);
    const shift = d => menuButtons[(menuButtons.indexOf(mb) + d + menuButtons.length) % menuButtons.length];
    switch (e.key) {
      case 'Escape': closeMenus(true); break;
      case 'ArrowDown':
        if (idx < 0) openMenu(mb, 'first'); else items[(idx + 1) % items.length].focus();
        break;
      case 'ArrowUp':
        if (idx < 0) openMenu(mb, 'last'); else items[(idx - 1 + items.length) % items.length].focus();
        break;
      case 'ArrowRight': case 'ArrowLeft': {
        const next = shift(e.key === 'ArrowRight' ? 1 : -1);
        if (openMenuButton) openMenu(next, 'first'); else next.focus();
        break;
      }
      case 'Home': if (idx >= 0) items[0].focus(); else return;
        break;
      case 'End': if (idx >= 0) items[items.length - 1].focus(); else return;
        break;
      case 'Tab': closeMenus(); return;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();   // keep menu navigation keys away from the global plot shortcuts
  });

  function deleteSelection() {
    const obj = state.selection;
    if (!obj) return;
    const what = obj.kind === 'channel' ? 'channel' : obj.kind === 'dataset' ? 'data set' : 'collection';
    if (!confirm(`Delete ${what} "${obj.label}"?`)) return;
    checkpoint(`Delete ${what[0].toUpperCase()}${what.slice(1)}`);
    state.manager.remove(obj);
    select(null);
    buildTree();
    markDirty();
    requestRender();
  }

  // ------------------------------------------------------------------ add data (readers)
  const addDlg = $('dlg-add');
  const addReader = $('add-reader');
  for (const r of F.readers) {
    const o = document.createElement('option');
    o.value = r.id;
    o.textContent = r.name;
    addReader.appendChild(o);
  }
  addReader.value = localStorage.getItem(LS_READER) || F.readers[0].id;
  if (!addReader.value) addReader.value = F.readers[0].id;
  const showReaderDesc = () => { $('add-desc').textContent = (F.getReader(addReader.value) || {}).description || ''; };
  addReader.addEventListener('change', showReaderDesc);

  let pendingFile = null, pendingHandle = null;
  $('add-file').addEventListener('change', async () => {
    pendingFile = $('add-file').files[0] || null;
    pendingHandle = null;
    await suggestReader(pendingFile);
  });

  async function suggestReader(file) {
    $('add-detect').textContent = '';
    $('add-ok').disabled = !file;
    if (!file) return;
    const r = await F.detectReader(file);
    if (r) {
      addReader.value = r.id;
      $('add-detect').textContent = `Detected file type: ${r.name}`;
    } else {
      $('add-detect').textContent = 'File type could not be detected - please choose a reader.';
    }
    showReaderDesc();
  }

  async function openAddDialog(file = null, handle = null) {
    pendingFile = file;
    pendingHandle = handle;
    const input = $('add-file');
    input.value = '';
    if (file) {
      try { const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files; } catch (e) { /* not supported */ }
    }
    showReaderDesc();
    addDlg.returnValue = '';
    addDlg.showModal();
    await suggestReader(file);
  }

  addDlg.addEventListener('close', async () => {
    if (addDlg.returnValue !== 'ok' || !pendingFile) return;
    const reader = F.getReader(addReader.value);
    localStorage.setItem(LS_READER, reader.id);
    await loadDataFiles([{ file: pendingFile, reader, handle: pendingHandle }]);
  });

  // items: [{ file, reader, handle? }]. Files that load are added to the recent files list.
  async function loadDataFiles(items) {
    const errors = [];
    const wasEmpty = state.manager.isEmpty;
    const countBefore = state.manager.collections.length;
    const undoEntry = { label: 'Add Data', mergeKey: null, time: 0, snap: snapshot() };
    for (const { file, reader, handle } of items) {
      if (!reader) { errors.push(`${file.name}: file type not recognised.`); continue; }
      showBusy(`Loading ${file.name}…`);
      await nextPaint();
      const before = state.manager.collections.length;
      try {
        await F.loadFile(reader, file, state.manager, viewportHeightForScaling());
        F.recent.add({ name: file.name, kind: 'data', readerId: reader.id, handle, file }).then(refreshRecent);
      } catch (e) {
        state.manager.collections.length = before;   // discard a partially created collection
        errors.push(`${file.name} (${reader.name}):\n${e.message || e}`);
      }
    }
    hideBusy();
    if (state.manager.collections.length > countBefore) pushUndo(undoEntry);
    if (state.manager.collections.length) {
      // Same as CFuseView::OnBnClickedAdd: fit the longest waveform on screen.
      const max = state.manager.getMaxTime();
      if (max > 0) state.vp.timeWindow = Math.max(MIN_TIME_WINDOW, max * 1.1);
      state.vp.verticalPixelOffset = 60;
      state.vp.timeOffset = -state.vp.timeWindow / 10;
      if (wasEmpty || items.length) markDirty();
    }
    select(null);
    buildTree();
    requestRender();
    if (errors.length) alert('Error loading data:\n\n' + errors.join('\n\n'));
  }

  // ------------------------------------------------------------------ clone + filter node graph (CCloneDlg)
  const cloneDlg = $('dlg-clone');
  const nodeDlg = $('dlg-node');
  const cloneFilter = $('clone-filter');
  const cloneColour = $('clone-colour');
  const cloneSwatches = $('clone-swatches');
  // Working options of each filter type while a node's dialog is open (switching type keeps each type's settings).
  let filterOptions = {};
  // What the node's filter is applied to: src is the node's input (the result of the nodes before it),
  // srcKey identifies the node, exclude lists channels that cannot be combined with, fixed are other non-waveform inputs.
  let filterCtx = { src: null, srcKey: '', exclude: new Set(), fixed: [] };
  for (const f of F.filters) {
    const o = document.createElement('option');
    o.value = f.id;
    o.textContent = f.name;
    cloneFilter.appendChild(o);
    filterOptions[f.id] = f.defaults();
  }
  cloneFilter.addEventListener('change', renderFilterOptions);
  // Option handlers run on the inputs themselves, so by the time the event bubbles here the options are up to date.
  $('clone-options').addEventListener('input', updateCloneFormula);
  $('clone-options').addEventListener('change', updateCloneFormula);

  // ------------------------------------------------------------------ formula preview
  const SUBSCRIPTS = '\u2080\u2081\u2082\u2083\u2084\u2085\u2086\u2087\u2088\u2089';
  const sub = n => String(n).replace(/\d/g, d => SUBSCRIPTS[d]);
  function fmtNum(v) {
    const x = v == null || v === '' ? NaN : Number(v);
    return Number.isFinite(x) ? String(+x.toPrecision(6)).replace('-', '\u2212') : '?';
  }
  // " × k + b" with the offset sign folded in; empty when it is the identity.
  function linearTail(k, b) {
    const kn = k == null || k === '' ? 1 : Number(k), bn = b == null || b === '' ? 0 : Number(b);
    let s = kn === 1 ? '' : ` \u00d7 ${fmtNum(kn)}`;
    if (bn !== 0) s += bn < 0 || Object.is(bn, -0) ? ` \u2212 ${fmtNum(-bn)}` : ` + ${fmtNum(bn)}`;
    return s;
  }
  const channelName = ch => `${ch.labelStr || '(unnamed)'}${ch.units ? ` (${ch.units})` : ''}`;
  const windowIndices = half => half ? `x[i\u2212${half}] \u2026 x[i+${half}]` : 'x[i]';

  // Returns { lines, legend } describing what the selected filter does to each sample.
  function filterFormula(f, opts, src) {
    const srcLegend = src ? `x = ${channelName(src)}` : 'x = source sample';
    const legend = parts => parts.filter(Boolean).join('  \u00b7  ');
    switch (f.id) {
      case 'FilterAverage': {
        const w = Math.trunc(opts.windowSize);
        if (!(w > 1)) return { lines: ['y[i] = mean of x over the window'], legend: 'Window size must be greater than 1.' };
        const half = Math.floor(w / 2);
        return {
          lines: [`y[i] = mean( ${windowIndices(half)} )`],
          legend: legend([srcLegend, `${2 * half + 1} samples centred on i, missing samples skipped; fewer at the ends`])
        };
      }
      case 'FilterUnitConversion': {
        const p = f.groups[opts.group] && f.groups[opts.group].presets[opts.preset];
        const units = (opts.units || '').trim();
        return {
          lines: [`y = x${linearTail(opts.factor, opts.offset) || ' (unchanged)'}`],
          legend: legend([srcLegend, `y = new value${units ? ` (${units})` : ''}`, p && !p.custom ? p.name : ''])
        };
      }
      case 'FilterDerivative': {
        const w = Math.trunc(opts.windowSize);
        if (!(w >= 3)) return { lines: ['y[i] = dx/dt'], legend: 'Window must be at least 3 samples.' };
        const half = ((w | 1) - 1) / 2;
        const lines = half === 1
          ? ['y[i] = (x[i+1] \u2212 x[i\u22121]) / (t[i+1] \u2212 t[i\u22121])']
          : [`y[i] = least-squares slope of x vs t over ${windowIndices(half)}`];
        const units = (opts.units || '').trim() || F.calculus.derivativeUnits(src ? src.units : '');
        return { lines, legend: legend([srcLegend, 't = time (s)', `y${units ? ` (${units})` : ''} = rate of change per second`]) };
      }
      case 'FilterIntegral': {
        const hasBase = opts.baseline === 'start' || opts.baseline === 'value';
        const xb = v => hasBase ? `(${v} \u2212 b)` : v;
        const lines = [
          `y[i] = y[i\u22121] + \u00bd\u00b7(${xb('x[i]')} + ${xb('x[i\u22121]')})\u00b7(t[i] \u2212 t[i\u22121])`,
          `y[0] = ${fmtNum(opts.initial || 0)}`
        ];
        const units = (opts.units || '').trim() || F.calculus.integralUnits(src ? src.units : '');
        const base = opts.baseline === 'start' ? `b = mean of x over the first ${fmtNum(opts.baselineSeconds)} s`
          : opts.baseline === 'value' ? `b = ${fmtNum(opts.baselineValue)}` : '';
        return { lines, legend: legend([srcLegend, 't = time (s)', base, `y${units ? ` (${units})` : ''} = running total`]) };
      }
      case 'FilterCombine': {
        const op = f.operations.find(o => o.id === opts.operation);
        const all = state.manager.channels();
        const others = [...filterCtx.fixed, ...opts.channelIds.map(id => all.find(c => c.id === id)).filter(Boolean)];
        const inputs = op.ordered || opts.includeSelf ? [src, ...others].filter(Boolean) : others;
        if (!others.length) {
          return { lines: ['y = (select channels to combine with)'], legend: srcLegend };
        }
        const v = inputs.map((c, i) => `x${sub(i + 1)}`);
        const n = v.length;
        let expr;
        switch (op.id) {
          case 'average': expr = n > 1 ? `(${v.join(' + ')}) / ${n}` : v[0]; break;
          case 'sum': expr = v.join(' + '); break;
          case 'subtract': expr = v.join(' \u2212 '); break;
          case 'multiply': expr = v.join(' \u00d7 '); break;
          case 'divide': expr = v.join(' \u00f7 '); break;
          case 'min': expr = `min(${v.join(', ')})`; break;
          case 'max': expr = `max(${v.join(', ')})`; break;
          case 'magnitude': expr = `\u221a(${v.map(s => s + '\u00b2').join(' + ')})`; break;
          default: expr = '?';
        }
        const tail = linearTail(opts.factor, opts.offset);
        if (tail && /[ +\u2212\u00d7\u00f7]/.test(expr) && !/^\(.*\)$/.test(expr) && !/^(min|max|\u221a)\(/.test(expr)) expr = `(${expr})`;
        const names = inputs.map((c, i) => `${v[i]} = ${channelName(c)}`);
        const notes = [
          inputs.some(c => c !== src && src && (c.parent !== src.parent || c.timeShift !== src.timeShift))
            ? 'other channels interpolated onto this channel\u2019s sample times' : '',
          opts.missing === 'skip' && ['average', 'sum', 'min', 'max', 'magnitude'].includes(op.id) && n > 1
            ? 'channels without data at a sample are left out' : ''
        ];
        return { lines: [`y = ${expr}${tail}`], legend: legend([...names, ...notes]) };
      }
      case 'FilterTimeStretch': {
        let k = NaN, a = 0;
        try { k = f.factorFor(src, opts); a = f.anchorFor(src, opts.anchor); } catch (e) { /* shown as '?' */ }
        const kStr = fmtNum(k);
        const as = fmtNum(a / 1000);
        const line = opts.anchor === 'zero' || !a ? `t\u2032 = t \u00d7 ${kStr}` : `t\u2032 = ${as} + (t \u2212 ${as}) \u00d7 ${kStr}`;
        return {
          lines: [line, 'y = x (values unchanged)'],
          legend: legend(['t = sample time (s)', 't\u2032 = new sample time (s)', srcLegend])
        };
      }
    }
    return { lines: [], legend: '' };
  }

  function updateCloneFormula() {
    const f = F.getFilter(cloneFilter.value);
    const main = $('clone-formula-main');
    main.textContent = '';
    if (!f) return;
    const { lines, legend } = filterFormula(f, filterOptions[f.id], filterCtx.src);
    for (const text of lines) {
      const div = document.createElement('div');
      div.textContent = text;
      main.appendChild(div);
    }
    $('clone-formula-legend').textContent = legend;
  }

  function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = l - c / 2;
    const rgb = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] :
      h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return rgb.map(v => Math.round((v + m) * 255));
  }
  function relativeLuminance(rgb) {
    const linear = rgb.map(v => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }
  function colourDistance(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / (255 * Math.sqrt(3));
  }
  function suggestedCloneColours() {
    const backgroundLuminance = relativeLuminance(colour.hexToColour(state.plotBackground));
    const existing = state.manager.channels().filter(ch => !ch.isString).map(ch => ch.color);
    const candidates = new Map();
    for (let hue = 0; hue < 360; hue += 12) {
      for (const saturation of [0.75, 0.9, 1]) {
        for (let lightness = 8; lightness <= 92; lightness += 4) {
          const rgb = hslToRgb(hue, saturation, lightness / 100);
          const luminance = relativeLuminance(rgb);
          const contrast = (Math.max(luminance, backgroundLuminance) + 0.05) /
            (Math.min(luminance, backgroundLuminance) + 0.05);
          if (contrast < 3) continue;
          const hex = colour.colourToHex(rgb);
          candidates.set(hex, rgb);
        }
      }
    }

    const chosen = [];
    while (chosen.length < 6 && candidates.size) {
      let bestHex = '', bestScore = -1;
      for (const [hex, rgb] of candidates) {
        const references = existing.concat(chosen.map(item => item.rgb));
        let score = 1;
        for (const other of references) score = Math.min(score, colourDistance(rgb, other));
        if (score > bestScore) { bestHex = hex; bestScore = score; }
      }
      chosen.push({ hex: bestHex, rgb: candidates.get(bestHex) });
      candidates.delete(bestHex);
    }
    return chosen.map(item => item.hex);
  }
  function updateCloneSwatchSelection() {
    for (const button of cloneSwatches.children) {
      button.setAttribute('aria-pressed', String(button.dataset.colour === cloneColour.value));
    }
  }
  cloneColour.addEventListener('input', updateCloneSwatchSelection);
  function renderCloneSwatches() {
    cloneSwatches.textContent = '';
    for (const hex of suggestedCloneColours()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.colour = hex;
      button.title = hex;
      button.setAttribute('aria-label', `Use colour ${hex}`);
      button.style.backgroundColor = hex;
      button.addEventListener('click', () => {
        cloneColour.value = hex;
        updateCloneSwatchSelection();
        syncCloneOutput();
      });
      cloneSwatches.appendChild(button);
    }
    updateCloneSwatchSelection();
  }

  function numberField(labelText, value, onChange, attrs = {}) {
    const label = document.createElement('label');
    label.textContent = labelText;
    const input = document.createElement('input');
    input.type = attrs.type || 'number';
    input.value = value;
    if (attrs.step) input.step = attrs.step;
    if (attrs.min != null) input.min = attrs.min;
    if (attrs.readOnly) input.readOnly = true;
    if (attrs.placeholder) input.placeholder = attrs.placeholder;
    input.addEventListener('input', () => onChange(input.value));
    label.appendChild(input);
    return { label, input };
  }

  function selectField(labelText, items, value, onChange) {
    const label = document.createElement('label');
    label.textContent = labelText;
    const select = document.createElement('select');
    for (const [v, text] of items) select.add(new Option(text, v));
    select.value = value;
    if (onChange) select.addEventListener('change', () => onChange(select.value));
    label.appendChild(select);
    return { label, select };
  }

  function renderFilterOptions() {
    const f = F.getFilter(cloneFilter.value);
    const opts = filterOptions[f.id];
    $('clone-desc').textContent = f.description;
    const box = $('clone-options');
    box.textContent = '';
    const srcUnits = filterCtx.src ? filterCtx.src.units : '';
    if (f.id === 'FilterAverage') {
      box.appendChild(numberField('Window size (samples)', opts.windowSize, v => { opts.windowSize = parseInt(v, 10); }, { min: 2, step: 1 }).label);
    } else if (f.id === 'FilterDerivative') {
      const win = numberField('Smoothing window (samples, odd)', opts.windowSize, v => { opts.windowSize = parseInt(v, 10); }, { min: 3, step: 2 });
      const units = numberField('New units', opts.units, v => { opts.units = v; }, { type: 'text', placeholder: F.calculus.derivativeUnits(srcUnits) });
      win.label.className = units.label.className = 'half';
      box.append(win.label, units.label);
    } else if (f.id === 'FilterIntegral') {
      const baseline = selectField('Subtract baseline before integrating', [
        ['none', 'None'], ['start', 'Mean of the first N seconds (e.g. on the pad)'], ['value', 'Fixed value']
      ], opts.baseline, v => { opts.baseline = v; sync(); });
      const secs = numberField('Baseline duration (s)', opts.baselineSeconds, v => { opts.baselineSeconds = parseFloat(v); }, { min: 0, step: 'any' });
      const value = numberField(`Baseline value${srcUnits ? ` (${srcUnits})` : ''}`, opts.baselineValue, v => { opts.baselineValue = parseFloat(v); }, { step: 'any' });
      const initial = numberField('Initial value', opts.initial, v => { opts.initial = parseFloat(v); }, { step: 'any' });
      const units = numberField('New units', opts.units, v => { opts.units = v; }, { type: 'text', placeholder: F.calculus.integralUnits(srcUnits) });
      const sync = () => {
        secs.label.hidden = opts.baseline !== 'start';
        value.label.hidden = opts.baseline !== 'value';
      };
      secs.label.className = value.label.className = 'third';
      initial.label.className = units.label.className = 'third';
      box.append(baseline.label, secs.label, value.label, initial.label, units.label);
      sync();
    } else if (f.id === 'FilterUnitConversion') {
      const selectFieldIdx = labelText => {
        const label = document.createElement('label');
        label.textContent = labelText;
        const select = document.createElement('select');
        label.appendChild(select);
        return { label, select };
      };
      const fillSelect = (select, items, value) => {
        select.textContent = '';
        items.forEach((it, i) => {
          const o = document.createElement('option');
          o.value = i; o.textContent = it.name;
          select.appendChild(o);
        });
        select.value = value;
      };
      const type = selectFieldIdx('Type');
      const conv = selectFieldIdx('Conversion');
      fillSelect(type.select, f.groups, opts.group);
      fillSelect(conv.select, f.groups[opts.group].presets, opts.preset);
      const factor = numberField('Factor', opts.factor, v => { opts.factor = parseFloat(v); }, { step: 'any' });
      const offset = numberField('Offset', opts.offset, v => { opts.offset = parseFloat(v); }, { step: 'any' });
      const units = numberField('New units', opts.units, v => { opts.units = v; }, { type: 'text' });
      const sync = () => {
        const p = f.groups[opts.group].presets[opts.preset];
        if (!p.custom) { opts.factor = p.factor; opts.offset = p.offset; opts.units = p.units; }
        factor.input.value = opts.factor;
        offset.input.value = opts.offset;
        units.input.value = opts.units;
        factor.input.readOnly = offset.input.readOnly = units.input.readOnly = !p.custom;
      };
      type.select.addEventListener('change', () => {
        opts.group = +type.select.value;
        opts.preset = 0;
        fillSelect(conv.select, f.groups[opts.group].presets, 0);
        sync();
      });
      conv.select.addEventListener('change', () => { opts.preset = +conv.select.value; sync(); });
      type.label.className = conv.label.className = 'half';
      factor.label.className = offset.label.className = units.label.className = 'third';
      box.append(type.label, conv.label, factor.label, offset.label, units.label);
      sync();
    } else if (f.id === 'FilterCombine') {
      renderCombineOptions(f, opts, box);
    } else if (f.id === 'FilterTimeStretch') {
      renderTimeStretchOptions(f, opts, box);
    }
    updateCloneFormula();
  }

  function renderTimeStretchOptions(f, opts, box) {
    const src = filterCtx.src;
    const tm = src && channelTiming(src);
    // Fill in the current duration and rate once per node, not each time its dialog is opened.
    if (tm && opts.sourceId !== filterCtx.srcKey) {
      opts.sourceId = filterCtx.srcKey;
      opts.duration = +(tm.end - tm.start).toPrecision(6);
      opts.recordedRate = tm.rate ? +tm.rate.toPrecision(6) : '';
    }
    const mode = selectField('Specify the stretch as', f.modes.map(m => [m.id, m.name]), opts.mode, v => { opts.mode = v; sync(); });
    const factor = numberField('Multiply times by', opts.factor, v => { opts.factor = v; update(); }, { step: 'any', min: 0 });
    const percent = numberField('New length as % of original', opts.percent, v => { opts.percent = v; update(); }, { step: 'any', min: 0 });
    const change = numberField('Change in length (%, negative to compress)', opts.change, v => { opts.change = v; update(); }, { step: 'any' });
    const duration = numberField(`New duration (s)${tm ? `, currently ${+(tm.end - tm.start).toPrecision(6)} s` : ''}`, opts.duration,
      v => { opts.duration = v; update(); }, { step: 'any', min: 0 });
    const recorded = numberField('Recorded / assumed rate (Hz)', opts.recordedRate, v => { opts.recordedRate = v; update(); }, { step: 'any', min: 0 });
    const actual = numberField('Actual rate (Hz)', opts.actualRate, v => { opts.actualRate = v; update(); }, { step: 'any', min: 0 });
    recorded.label.className = actual.label.className = 'half';
    const anchor = selectField('Keep fixed (stretch about)', [
      ['zero', 'Time 0'], ['start', 'First sample'], ['end', 'Last sample']
    ], opts.anchor, v => { opts.anchor = v; update(); });
    const note = document.createElement('p');
    note.className = 'desc combine-note';

    const update = () => {
      if (!src) { note.textContent = ''; return; }
      try {
        const k = f.factorFor(src, opts);
        const r = f.rangeOf(src);
        let text = `Times \u00d7 ${+k.toPrecision(6)} (${k >= 1 ? '+' : '\u2212'}${+Math.abs((k - 1) * 100).toPrecision(4)}%).`;
        if (r) {
          const a = f.anchorFor(src, opts.anchor), s = x => +((a + (x - a) * k) / 1000).toFixed(3);
          text += ` ${+(r[0] / 1000).toFixed(3)}\u2013${+(r[1] / 1000).toFixed(3)} s becomes ${s(r[0])}\u2013${s(r[1])} s`;
          if (tm && tm.rate) text += `, ${+(tm.rate / k).toPrecision(4)} Hz`;
          text += '.';
        }
        note.textContent = text;
      } catch (e) {
        note.textContent = e.message || String(e);
      }
    };
    const sync = () => {
      factor.label.hidden = opts.mode !== 'factor';
      percent.label.hidden = opts.mode !== 'percent';
      change.label.hidden = opts.mode !== 'change';
      duration.label.hidden = opts.mode !== 'duration';
      recorded.label.hidden = actual.label.hidden = opts.mode !== 'rate';
      update();
    };
    box.append(mode.label, factor.label, percent.label, change.label, duration.label, recorded.label, actual.label, anchor.label, note);
    sync();
  }

  // Average sample rate (Hz) and time range (s, as displayed) of a channel.
  function channelTiming(ch) {
    const t = ch.parent ? ch.parent.sampleTimes : [], n = Math.min(t.length, ch.length);
    if (!n) return null;
    const t0 = t[0], t1 = ch.parent.getMaxTime();
    return { rate: n > 1 && t1 > t0 ? (n - 1) * 1000 / (t1 - t0) : 0, start: (t0 + ch.timeShift) / 1000, end: (t1 + ch.timeShift) / 1000 };
  }
  function describeTiming(ch) {
    const tm = channelTiming(ch);
    if (!tm) return 'no samples';
    const rate = tm.rate >= 100 ? tm.rate.toFixed(0) : +tm.rate.toPrecision(3);
    return `${rate} Hz, ${+tm.start.toFixed(2)}\u2013${+tm.end.toFixed(2)} s`;
  }

  function renderCombineOptions(f, opts, box) {
    const src = filterCtx.src;
    const candidates = [];
    for (const col of state.manager.collections) {
      for (const ds of col.datasets) {
        for (const c of ds.channelList) {
          if (c === src || c.isString || filterCtx.exclude.has(c)) continue;
          candidates.push({ ch: c, path: [col.label, ds.label].filter(Boolean).join(' \u203a ') });
        }
      }
    }
    const ids = new Set(opts.channelIds.filter(id => candidates.some(c => c.ch.id === id)));
    opts.channelIds = [...ids];

    const operation = selectField('Operation', f.operations.map(o => [o.id, o.name]), opts.operation, v => {
      opts.operation = v;
      // Skipping a missing channel suits average/min/max; for arithmetic it would make the result jump.
      opts.missing = ['average', 'min', 'max'].includes(v) ? 'skip' : 'gap';
      missing.select.value = opts.missing;
      sync();
    });
    const self = document.createElement('label');
    operation.label.className = 'inline prominent';
    self.className = 'check';
    const selfInput = document.createElement('input');
    selfInput.type = 'checkbox';
    selfInput.checked = opts.includeSelf;
    selfInput.addEventListener('change', () => { opts.includeSelf = selfInput.checked; sync(); });
    self.append(selfInput, ` Include this channel (${src ? src.labelStr : ''}) in the result`);

    const heading = document.createElement('div');
    heading.className = 'combine-heading';
    heading.textContent = filterCtx.fixed.length
      ? `Combine with (also ${filterCtx.fixed.length} input${filterCtx.fixed.length > 1 ? 's' : ''} connected from other nodes)`
      : 'Combine with';
    const list = document.createElement('div');
    list.id = 'clone-channels';
    if (!candidates.length) list.textContent = 'There are no other numeric channels loaded.';
    for (const { ch, path } of candidates) {
      const row = document.createElement('label');
      row.className = 'check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = ids.has(ch.id);
      cb.addEventListener('change', () => {
        if (cb.checked) ids.add(ch.id); else ids.delete(ch.id);
        opts.channelIds = [...ids];
        sync();
      });
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = colour.colourToCss(ch.color);
      const text = document.createElement('span');
      text.textContent = `${ch.labelStr || '(unnamed)'}${ch.units ? ` (${ch.units})` : ''}`;
      const info = document.createElement('small');
      info.textContent = `${path ? path + ' \u00b7 ' : ''}${describeTiming(ch)}`;
      text.appendChild(info);
      row.append(cb, swatch, text);
      list.appendChild(row);
    }

    const missing = selectField('Where a channel has no data (outside its time range)', [
      ['skip', 'Combine the channels that do have data'], ['gap', 'Leave a gap'],
      ['zero', 'Treat as 0 (result covers the full length of all channels)']
    ], opts.missing, v => { opts.missing = v; sync(); });
    const method = selectField('Resampling', [
      ['linear', 'Linear interpolation'], ['nearest', 'Nearest sample']
    ], opts.method, v => { opts.method = v; });
    const units = numberField('New units', opts.units, v => { opts.units = v; }, { type: 'text' });
    const factor = numberField('Multiply result by (factor)', opts.factor, v => { opts.factor = v; }, { step: 'any', placeholder: '1' });
    const offset = numberField('Then add (offset)', opts.offset, v => { opts.offset = v; }, { step: 'any', placeholder: '0' });
    const note = document.createElement('p');
    note.className = 'desc combine-note';
    method.label.className = units.label.className = 'half';
    factor.label.className = offset.label.className = 'half';
    factor.label.title = offset.label.title = 'Result = combined value \u00d7 factor + offset, e.g. to apply a constant such as an area';

    const sync = () => {
      const op = f.operations.find(o => o.id === opts.operation);
      self.hidden = !!op.ordered;
      const chosen = [...filterCtx.fixed, ...candidates.filter(c => ids.has(c.ch.id)).map(c => c.ch)];
      const inputs = (op.ordered || opts.includeSelf) && src ? [src, ...chosen] : chosen;
      units.input.placeholder = f.combineUnits(op.id, inputs.map(c => c.units)) || '(none)';
      const msgs = [];
      if (src) msgs.push(`The result uses the sample times of ${src.labelStr} (${describeTiming(src)}); other channels are resampled onto them.`);
      const fastest = chosen.reduce((m, c) => { const t = channelTiming(c); return t && t.rate > (m ? m.rate : 0) ? { ch: c, rate: t.rate } : m; }, null);
      const own = src && channelTiming(src);
      if (fastest && own && fastest.rate > own.rate * 1.5) {
        msgs.push(`${fastest.ch.labelStr} is sampled faster; clone it instead to keep its detail.`);
      }
      if (opts.missing === 'zero' && own) {
        const ranges = inputs.map(channelTiming).filter(Boolean);
        const lo = Math.min(own.start, ...ranges.map(r => r.start)), hi = Math.max(own.end, ...ranges.map(r => r.end));
        if (lo < own.start || hi > own.end) {
          msgs.push(`The result will span ${+lo.toFixed(2)}\u2013${+hi.toFixed(2)} s, so it will be put in a new data set.`);
        }
      }
      const unitSet = new Set(inputs.map(c => (c.units || '').trim()));
      if (!['multiply', 'divide'].includes(op.id) && unitSet.size > 1) {
        msgs.push(`Warning: the channels have different units (${[...unitSet].map(u => u || 'none').join(', ')}).`);
      }
      note.textContent = msgs.join(' ');
    };
    box.append(operation.label, self, heading, list, missing.label, method.label, units.label, factor.label, offset.label, note);
    sync();
  }

  // ------------------------------------------------------------------ node graph editor in the clone dialog
  const graphEnv = () => {
    const live = new Set(state.manager.channels());
    return { viewportHeight: viewportHeightForScaling(), isLive: ch => live.has(ch) };
  };
  const graphEditor = new F.nodeGraph.NodeEditor($('clone-graph'), { onOpen: openNodeDialog, env: graphEnv });
  // Channel whose saved node graph was loaded into the dialog, or null for a fresh graph.
  let cloneTarget = null;
  const cloneMode = () => cloneTarget && cloneDlg.querySelector('input[name="clone-mode"]:checked').value === 'update' ? 'update' : 'new';

  // Every channel that can be dragged into the graph as a waveform; a channel cannot feed its own update.
  function paletteChannels() {
    const out = [];
    const skip = cloneMode() === 'update' ? cloneTarget : null;
    for (const col of state.manager.collections) {
      for (const ds of col.datasets) {
        for (const ch of ds.channelList) {
          if (ch !== skip) out.push({ ch, path: [col.label, ds.label].filter(Boolean).join(' \u203a ') });
        }
      }
    }
    return out;
  }
  function syncCloneOutput() { graphEditor.setOutput($('clone-name').value.trim(), cloneColour.value); }
  $('clone-name').addEventListener('input', syncCloneOutput);
  cloneColour.addEventListener('input', syncCloneOutput);

  function applyCloneMode() {
    const ch = state.selectedChannel;
    const update = cloneMode() === 'update';
    $('clone-title').textContent = update ? 'Edit Filter Nodes' : 'Clone Channel';
    $('clone-name-label').textContent = update ? 'Name' : 'New name';
    if (update) {
      $('clone-name').value = ch.labelStr;
      cloneColour.value = colour.colourToHex(ch.color);
    } else {
      $('clone-name').value = `${ch.labelStr}_copy`;
      if (cloneSwatches.firstElementChild) cloneColour.value = cloneSwatches.firstElementChild.dataset.colour;
    }
    updateCloneSwatchSelection();
    syncCloneOutput();
  }
  for (const radio of cloneDlg.querySelectorAll('input[name="clone-mode"]')) {
    radio.addEventListener('change', () => {
      applyCloneMode();
      graphEditor.channels = paletteChannels();
      graphEditor.renderPalette();
      graphEditor.changed();
    });
  }

  function openCloneDialog() {
    const ch = state.selectedChannel;
    if (!ch) return;
    cloneTarget = ch.nodeGraph ? ch : null;
    $('clone-mode').hidden = !cloneTarget;
    if (cloneTarget) {
      $('clone-mode-update').textContent = `Update \u201c${ch.labelStr}\u201d in place`;
      cloneDlg.querySelector('input[name="clone-mode"][value="update"]').checked = true;
    }
    $('clone-colour').value = '#000080';
    renderCloneSwatches();
    applyCloneMode();
    graphEditor.load(cloneTarget ? ch.nodeGraph.clone() : F.nodeGraph.defaultGraph(ch), paletteChannels());
    cloneDlg.returnValue = '';
    cloneDlg.showModal();
    graphEditor.fit();
  }

  // The result goes into the data set whose sample times it shares, or a new data set when it has its own.
  function attachResult(result, col) {
    const ds = result.parent;
    if (ds.origin) {
      ds.remove(result);
      ds.origin.addChannel(result);
    } else col.addDataSet(ds);
    return result;
  }

  // Replaces the data of a channel made by a node graph, keeping its identity and, when the units are unchanged, its scale.
  function updateChannelInPlace(target, result, col) {
    const rds = result.parent, oldDs = target.parent;
    let ds;
    if (rds.origin) ds = rds.origin;
    else if (oldDs.channelList.length === 1) {
      oldDs.setSampleTimesMs(rds.sampleTimes);
      ds = oldDs;
    } else {
      rds.remove(result);
      (oldDs.parent || col).addDataSet(rds);
      ds = rds;
    }
    if (ds !== oldDs) {
      oldDs.remove(target);
      ds.addChannel(target);
      if (!oldDs.channelList.length && oldDs.parent) oldDs.parent.remove(oldDs);
    }
    const unitsChanged = (target.units || '') !== (result.units || '');
    if (result.isString) target.setStringData(result.strings);
    else target.setNumericData(result.data, result.type);
    target.units = result.units;
    target.conversion = result.conversion;
    target.decimal = result.decimal;
    target.timeShift = result.timeShift;
    if (unitsChanged) { target.vertScale = result.vertScale; target.zero = result.zero; }
    target.calculateMaxMin();
    if (result.properties.exists('filter')) target.properties.setOrAdd('filter', result.properties.get('filter'), F.DataType.String);
    return target;
  }

  // Evaluates the graph and creates or updates the channel; returns false (keeping the dialog open) on error.
  function commitClone() {
    const src = state.selectedChannel;
    if (!src) return true;
    const graph = graphEditor.graph;
    const target = cloneMode() === 'update' ? cloneTarget : null;
    if (target && graph.nodes.some(n => n.kind === 'source' && n.channel === target)) {
      alert(`"${target.labelStr}" cannot be an input to its own node graph.`);
      return false;
    }
    const { results, scratch } = F.nodeGraph.evaluate(graph, graphEnv());
    const out = results.get(graph.output.id);
    if (!out || out.error) {
      const bad = graph.nodes.map(n => ({ n, r: results.get(n.id) })).find(x => x.r && x.r.error && !x.r.upstream);
      const where = bad && bad.n.kind === 'filter' ? `${F.getFilter(bad.n.filter).name}: ` : '';
      alert(`The channel was not ${target ? 'updated' : 'created'} because the node graph has an error.\n\n${where}${bad ? bad.r.error : out.error}`);
      return false;
    }
    const result = F.nodeGraph.detachResult(out.channel, scratch);
    const primary = graph.primarySource();
    const col = (primary && primary.channel.parent && primary.channel.parent.parent) || src.parent.parent;
    checkpoint(target ? 'Edit Filter Nodes' : 'Clone');
    const ch = target ? updateChannelInPlace(target, result, col) : attachResult(result, col);
    ch.labelStr = $('clone-name').value.trim() || `${src.labelStr}_copy`;
    ch.color = colour.hexToColour(cloneColour.value);
    if (out.steps.length) ch.properties.setOrAdd('filter', out.steps.join(' \u2192 '), F.DataType.String);
    ch.nodeGraph = graph.hasFilters() ? graph.clone() : null;
    ch.updateProperties();
    buildTree();
    select(ch);
    markDirty();
    requestRender();
    return true;
  }
  cloneDlg.querySelector('form').addEventListener('submit', e => {
    if (e.submitter && e.submitter.value === 'ok' && !commitClone()) e.preventDefault();
  });

  // ------------------------------------------------------------------ filter node dialog
  let editingNode = null;
  function openNodeDialog(node, isNew = false) {
    const g = graphEditor.graph;
    const ev = graphEditor.evaluateNow();
    const inNode = g.inputNode(node, 0);
    const inR = inNode && ev.results.get(inNode.id);
    const extras = g.extraLinks(node).map(l => g.node(l.from));
    filterCtx = {
      src: (inR && inR.channel) || null,
      srcKey: `node:${node.id}`,
      exclude: new Set(cloneMode() === 'update' && cloneTarget ? [cloneTarget] : []),
      fixed: extras.filter(n => n.kind !== 'source').map(n => ev.results.get(n.id)).filter(r => r && r.channel).map(r => r.channel)
    };
    filterOptions = {};
    for (const f of F.filters) filterOptions[f.id] = f.defaults();
    filterOptions[node.filter] = { ...filterOptions[node.filter], ...JSON.parse(JSON.stringify(node.options || {})) };
    filterOptions.FilterCombine.channelIds = node.filter === 'FilterCombine'
      ? extras.filter(n => n.kind === 'source' && n.channel).map(n => n.channel.id) : [];
    editingNode = { node, isNew, stage: g.stages().get(node.id) || 1 };
    cloneFilter.value = node.filter;
    renderFilterOptions();
    updateNodeBadge();
    nodeDlg.returnValue = '';
    nodeDlg.showModal();
  }
  function updateNodeBadge() {
    if (!editingNode) return;
    const id = cloneFilter.value;
    const s = F.nodeGraph.styleOf({ kind: 'filter', filter: id, options: filterOptions[id] });
    $('node-badge').textContent = s.glyph;
    $('node-badge').style.background = s.colour;
    $('node-title').textContent = `Filter Node \u00b7 Stage ${editingNode.stage}`;
  }
  cloneFilter.addEventListener('change', updateNodeBadge);
  $('clone-options').addEventListener('change', updateNodeBadge);
  nodeDlg.addEventListener('close', () => {
    const editing = editingNode;
    editingNode = null;
    if (!editing) return;
    const { node, isNew } = editing;
    if (nodeDlg.returnValue === 'delete' || (isNew && nodeDlg.returnValue !== 'ok')) {
      graphEditor.removeNode(node.id);
      return;
    }
    if (nodeDlg.returnValue !== 'ok') return;
    node.filter = cloneFilter.value;
    const opts = JSON.parse(JSON.stringify(filterOptions[node.filter]));
    const ids = opts.channelIds;
    delete opts.channelIds;
    node.options = opts;
    graphEditor.graph.normalize(node);
    if (node.filter === 'FilterCombine') graphEditor.syncCombineSources(node, ids || []);
    graphEditor.changed();
  });

  // ------------------------------------------------------------------ options
  function openOptions() {
    $('opt-smooth').checked = state.smooth;
    $('opt-wheel').checked = state.wheelUpZoomsIn;
    $('opt-bg-colour').value = state.plotBackground;
    $('opt-grid-colour').value = state.timeGridColour;
    setScaleOpacityInput(state.scaleBgOpacity);
    $('opt-font-size').value = state.fontSizeIncrease;
    updateFontSizeOutput();
    $('dlg-options').returnValue = '';
    $('dlg-options').showModal();
  }
  function setScaleOpacityInput(opacity) {
    $('opt-scale-opacity').value = Math.round(opacity * 100);
    $('opt-scale-opacity-value').textContent = $('opt-scale-opacity').value + '%';
  }
  $('opt-scale-opacity').addEventListener('input', () => {
    $('opt-scale-opacity-value').textContent = $('opt-scale-opacity').value + '%';
  });
  function updateFontSizeOutput() {
    const n = Number($('opt-font-size').value);
    $('opt-font-size-value').textContent = n ? `+${n} px` : 'Normal';
  }
  $('opt-font-size').addEventListener('input', updateFontSizeOutput);
  const PLOT_PRESETS = {
    light: { background: F.DEFAULT_PLOT_BACKGROUND, grid: F.DEFAULT_TIME_GRID_COLOUR, scaleOpacity: F.DEFAULT_SCALE_BG_OPACITY },
    grey: { background: '#d2d2d2', grid: '#c3c3c3', scaleOpacity: 0.15 },
    dark: { background: '#0a0a0a', grid: '#2e2e2e', scaleOpacity: 0.15 }
  };
  function applyPlotPreset(p) {
    $('opt-bg-colour').value = p.background;
    $('opt-grid-colour').value = p.grid;
    setScaleOpacityInput(p.scaleOpacity);
  }
  $('opt-preset-light').addEventListener('click', () => applyPlotPreset(PLOT_PRESETS.light));
  $('opt-preset-grey').addEventListener('click', () => applyPlotPreset(PLOT_PRESETS.grey));
  $('opt-preset-dark').addEventListener('click', () => applyPlotPreset(PLOT_PRESETS.dark));
  $('dlg-options').addEventListener('close', () => {
    if ($('dlg-options').returnValue !== 'ok') return;
    state.smooth = $('opt-smooth').checked;
    state.wheelUpZoomsIn = $('opt-wheel').checked;
    state.plotBackground = $('opt-bg-colour').value;
    state.timeGridColour = $('opt-grid-colour').value;
    state.scaleBgOpacity = Number($('opt-scale-opacity').value) / 100;
    state.fontSizeIncrease = F.clampFontSizeIncrease($('opt-font-size').value);
    localStorage.setItem(LS_OPTIONS, JSON.stringify({
      smooth: state.smooth, wheelUpZoomsIn: state.wheelUpZoomsIn,
      plotBackground: state.plotBackground, timeGridColour: state.timeGridColour,
      scaleBgOpacity: state.scaleBgOpacity, fontSizeIncrease: state.fontSizeIncrease
    }));
    requestRender();
  });

  // ------------------------------------------------------------------ documents (.fus)
  function confirmDiscard() {
    return state.manager.isEmpty || !state.dirty || confirm('Discard the current data and changes?');
  }

  function newDocument() {
    if (!confirmDiscard()) return;
    state.manager.clear();
    clearHistory();
    F.videoOverlay.reset();
    state.fileName = '';
    state.fileHandle = null;
    state.dirty = false;
    select(null);
    buildTree();
    updateTitle();
    requestRender();
  }

  async function openDocument() {
    if (!confirmDiscard()) return;
    if (window.showOpenFilePicker) {
      try {
        const [handle] = await window.showOpenFilePicker({ types: [{ description: 'Fuse files', accept: { 'application/json': ['.fus'] } }] });
        await openFusFile(await handle.getFile(), handle);
      } catch (e) {
        if (e.name !== 'AbortError') alert(`Could not open file:\n${e.message || e}`);
      }
      return;
    }
    $('open-file').value = '';
    $('open-file').click();
  }
  $('open-file').addEventListener('change', () => {
    const f = $('open-file').files[0];
    if (f) openFusFile(f, null);
  });

  async function openFusFile(file, handle) {
    showBusy(`Opening ${file.name}…`);
    await nextPaint();
    try {
      const json = JSON.parse(await file.text());
      state.manager.importJSON(json);
      readNodeGraphs(json);
      clearHistory();
      F.videoOverlay.fromJSON(json.videooverlay);
      const v = json.viewport;
      if (v) {
        state.vp.timeOffset = +v.timeoffset || 0;
        state.vp.timeWindow = Math.max(MIN_TIME_WINDOW, +v.timewindow || 10000);
        state.vp.verticalPixelOffset = +v.offsety || 0;
      } else {
        fitTime(null);
      }
      state.fileName = file.name;
      state.fileHandle = handle;
      state.dirty = false;
      select(null);
      buildTree();
      updateTitle();
      requestRender();
      F.recent.add({ name: file.name, kind: 'fus', handle, file }).then(refreshRecent);
    } catch (e) {
      alert(`An error occurred while reading the Fuse file:\n${e.message || e}`);
    } finally {
      hideBusy();
    }
  }

  function serialise() {
    const vp = state.vp;
    const json = state.manager.toJSON({
      timeoffset: vp.timeOffset, timewindow: vp.timeWindow, offsetx: 0, offsety: Math.round(vp.verticalPixelOffset)
    });
    json.videooverlay = F.videoOverlay.toJSON();
    writeNodeGraphs(json);
    return JSON.stringify(json);
  }

  // Filter node graphs are saved with the channel they made, as "nodegraph". Their waveforms are referenced by
  // [collection, data set, channel] position in the file.
  function channelPaths() {
    const paths = new Map();
    state.manager.collections.forEach((col, ci) => col.datasets.forEach((ds, di) =>
      ds.channelList.forEach((ch, ki) => paths.set(ch, [ci, di, ki]))));
    return paths;
  }
  function writeNodeGraphs(json) {
    const paths = channelPaths();
    for (const [ch, [ci, di, ki]] of paths) {
      if (ch.nodeGraph) json.collections[ci].datasets[di].channels[ki].nodegraph = F.nodeGraph.toJSON(ch.nodeGraph, c => paths.get(c) || null);
    }
  }
  function readNodeGraphs(json) {
    const cols = state.manager.collections;
    const resolve = p => {
      const ds = cols[p[0]] && cols[p[0]].datasets[p[1]];
      return (ds && ds.channelList[p[2]]) || null;
    };
    for (const [ch, [ci, di, ki]] of channelPaths()) {
      const cj = json.collections[ci].datasets[di].channels[ki];
      if (!cj || !cj.nodegraph) continue;
      try {
        ch.nodeGraph = F.nodeGraph.fromJSON(cj.nodegraph, resolve);
      } catch (e) {
        ch.nodeGraph = null;
      }
    }
  }

  async function saveDocument(saveAs) {
    if (state.manager.isEmpty && !confirm('There is no data loaded. Save an empty file?')) return;
    showBusy('Saving…');
    await nextPaint();
    try {
      const text = serialise();
      if (!saveAs && state.fileHandle && state.fileHandle.createWritable) {
        await writeHandle(state.fileHandle, text);
      } else if (window.showSaveFilePicker) {
        hideBusy();
        const handle = await window.showSaveFilePicker({
          suggestedName: state.fileName || 'untitled.fus',
          types: [{ description: 'Fuse files', accept: { 'application/json': ['.fus'] } }]
        });
        showBusy('Saving…');
        await writeHandle(handle, text);
        state.fileHandle = handle;
        state.fileName = handle.name;
      } else {
        let name = state.fileName;
        if (saveAs || !name) {
          hideBusy();
          name = prompt('Save as file name:', state.fileName || 'untitled.fus');
          if (!name) return;
          if (!/\.fus$/i.test(name)) name += '.fus';
        }
        download(new Blob([text], { type: 'application/json' }), name);
        state.fileName = name;
      }
      state.dirty = false;
      updateTitle();
      F.recent.add(state.fileHandle
        ? { name: state.fileName, kind: 'fus', handle: state.fileHandle }
        : { name: state.fileName, kind: 'fus', file: new File([text], state.fileName, { type: 'application/json' }) }
      ).then(refreshRecent);
    } catch (e) {
      if (e.name !== 'AbortError') alert(`Could not save the file:\n${e.message || e}`);
    } finally {
      hideBusy();
    }
  }

  async function writeHandle(handle, text) {
    const w = await handle.createWritable();
    await w.write(text);
    await w.close();
  }

  // ------------------------------------------------------------------ recent files
  let recentEntries = [];

  async function refreshRecent() {
    recentEntries = await F.recent.list();
    const menu = $('recent-menu');
    menu.textContent = '';
    const listEl = $('empty-recent').querySelector('ul');
    listEl.textContent = '';
    recentEntries.forEach((entry, i) => {
      const reader = entry.kind === 'data' ? F.getReader(entry.readerId) : null;
      const note = reader ? reader.name : '';
      const title = entry.kind === 'fus' ? `Open ${entry.name}` : `Add data from ${entry.name}${note ? ` (${note})` : ''}`;
      const make = withNumber => {
        const b = document.createElement('button');
        b.type = 'button';
        b.title = title;
        if (withNumber) {
          b.setAttribute('role', 'menuitem');
          const num = document.createElement('span');
          num.className = 'recent-num';
          num.textContent = i + 1;
          b.appendChild(num);
        }
        const name = document.createElement('span');
        name.className = 'recent-name';
        name.textContent = entry.name;
        b.appendChild(name);
        if (note) {
          const n = document.createElement('span');
          n.className = 'recent-note';
          n.textContent = note;
          b.appendChild(n);
        }
        b.addEventListener('click', () => { closeMenus(); b.blur(); openRecent(entry); });
        return b;
      };
      menu.appendChild(make(true));
      const li = document.createElement('li');
      li.appendChild(make(false));
      listEl.appendChild(li);
    });
    if (!recentEntries.length) {
      const none = document.createElement('button');
      none.setAttribute('role', 'menuitem');
      none.disabled = true;
      none.textContent = 'No recent files';
      menu.appendChild(none);
    }
    $('empty-recent').hidden = !recentEntries.length;
    document.querySelector('[data-cmd="clearRecent"]').disabled = !recentEntries.length;
  }

  async function openRecent(entry) {
    let file;
    try {
      // Read first: a stored handle may need permission, which requires the click's user activation.
      file = await F.recent.getFile(entry);
    } catch (e) {
      if (e.name === 'AbortError') return;
      const msg = e.name === 'NotFoundError' ? 'The file was not found. It may have been moved, renamed or deleted.' : (e.message || String(e));
      if (confirm(`Could not open "${entry.name}":\n${msg}\n\nRemove it from the recent files list?`)) {
        await F.recent.remove(entry.id);
        refreshRecent();
      }
      return;
    }
    if (entry.kind === 'fus') {
      if (confirmDiscard()) await openFusFile(file, entry.handle || null);
    } else {
      const reader = F.getReader(entry.readerId) || await F.detectReader(file);
      await loadDataFiles([{ file, reader, handle: entry.handle || null }]);
    }
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function saveView() {
    if (rafId) { cancelAnimationFrame(rafId); frame(); }
    const c = document.createElement('canvas');
    c.width = renderer.base.width;
    c.height = renderer.base.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(renderer.base, 0, 0);
    ctx.drawImage(renderer.overlay, 0, 0);
    const base = (state.fileName || 'fuse-view').replace(/\.[^.]*$/, '');
    c.toBlob(b => download(b, `${base}.png`), 'image/png');
  }

  window.addEventListener('beforeunload', e => {
    if (state.dirty && !state.manager.isEmpty) { e.preventDefault(); e.returnValue = ''; }
  });

  // ------------------------------------------------------------------ mouse interaction
  let drag = null;              // { kind: 'pan' | 'measure' | 'edit', x, y }
  let lastRightDown = 0;

  function localPoint(e) {
    const r = overlay.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  overlay.addEventListener('contextmenu', e => e.preventDefault());

  overlay.addEventListener('pointerdown', e => {
    const p = localPoint(e);
    overlay.focus({ preventScroll: true });
    if (e.button === 0) {
      if (e.shiftKey) {
        state.measure.startTime = state.measure.endTime = timeAt(p.x);
        if (!state.measure.showBars) { state.measure.showBars = true; updateToolbar(); }
        drag = { kind: 'measure', x: p.x, y: p.y };
        requestRender(false);
      } else {
        drag = { kind: 'pan', x: p.x, y: p.y };
        plotArea.classList.add('panning');
      }
    } else if (e.button === 2) {
      const now = performance.now();
      if (now - lastRightDown < 350) {      // right double-click: zoom out
        lastRightDown = 0;
        zoomTime(1.3, p.x);
        return;
      }
      lastRightDown = now;
      if (state.selection && state.editMode !== 'normal') {
        drag = { kind: 'edit', x: p.x, y: p.y, moved: false, undo: { label: MODE_NAMES[state.editMode], mergeKey: null, time: 0, snap: snapshot() } };
      }
    } else {
      return;
    }
    if (drag) overlay.setPointerCapture(e.pointerId);
  });

  overlay.addEventListener('pointermove', e => {
    const p = localPoint(e);
    state.cursor.x = p.x;
    state.cursor.y = p.y;
    state.cursor.inside = p.x >= 0 && p.y >= 0 && p.x < renderer.width && p.y < renderer.height;
    state.cursorTime = timeAt(p.x);
    let base = false;
    if (drag) {
      const dx = p.x - drag.x, dy = p.y - drag.y;
      if (drag.kind === 'pan') {
        state.vp.timeOffset -= dx * msPerPixel();
        state.vp.verticalPixelOffset -= dy;
        base = true;
      } else if (drag.kind === 'measure') {
        state.measure.endTime = state.cursorTime;
      } else if (drag.kind === 'edit') {
        if (dx || dy) drag.moved = true;
        const sel = state.selection;
        switch (state.editMode) {
          case 'timeshift': sel.changeTimeShift(dx * msPerPixel()); break;
          case 'scale': sel.changeScaleBy(Math.max(0.1, 1.0 + 0.002 * dy)); break;
          case 'zero': sel.changeZeroByPixels(dy); break;
          case 'axis': sel.changeAxisBy(-dy); break;
        }
        base = true;
      }
      drag.x = p.x;
      drag.y = p.y;
    }
    if (base) requestRender(true);
    else if (drag || state.measure.showCrossCursor) requestRender(false);
    else $('st-cursor').textContent = `t = ${(state.cursorTime / 1000).toFixed(3)} s`;
  });

  function endDrag(e) {
    if (!drag) return;
    if (drag.kind === 'edit' && drag.moved) { pushUndo(drag.undo); afterEdit(); }
    if (drag.kind === 'pan' || drag.kind === 'edit') markDirty();
    drag = null;
    plotArea.classList.remove('panning');
    if (e && overlay.hasPointerCapture(e.pointerId)) overlay.releasePointerCapture(e.pointerId);
    requestRender(false);
  }
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);
  overlay.addEventListener('pointerleave', () => {
    if (drag) return;
    state.cursor.inside = false;
    requestRender(false);
  });

  overlay.addEventListener('dblclick', e => {
    if (e.button !== 0 || e.shiftKey) return;
    zoomTime(0.7, localPoint(e).x);
  });

  // Scale every numeric channel about its own zero line.
  function zoomAllVertical(multiplier) {
    const chs = state.manager.channels().filter(c => !c.isString);
    if (!chs.length) return;
    checkpoint('Vertical Zoom', 'vzoom');
    for (const ch of chs) {
      ch.changeScaleBy(multiplier);
      ch.updateProperties();
    }
    refreshProps();
    markDirty();
    requestRender();
  }

  overlay.addEventListener('wheel', e => {
    e.preventDefault();
    const vertical = e.shiftKey && state.editMode === 'normal';
    // Some browsers turn Shift+wheel into horizontal scrolling (deltaX).
    const delta = vertical ? (e.deltaY || e.deltaX) : e.deltaY;
    if (delta === 0) return;
    // Wheel up zooms in by default; turn the option off for the original Fuse behaviour (wheel up zooms out).
    const up = delta < 0;
    const zoomIn = state.wheelUpZoomsIn ? up : !up;
    if (vertical) zoomAllVertical(zoomIn ? 0.9 : 1.1);
    else zoomTime(zoomIn ? 0.9 : 1.1, localPoint(e).x);
  }, { passive: false });

  // ------------------------------------------------------------------ keyboard
  document.addEventListener('keydown', e => {
    const openDlg = document.querySelector('dialog[open]');
    if (openDlg) {
      // Fallback for browsers/environments where Escape doesn't close modal dialogs natively.
      if (e.key === 'Escape') { openDlg.close('cancel'); e.preventDefault(); }
      return;
    }
    if (openMenuButton && e.key === 'Escape') { closeMenus(); e.preventDefault(); return; }
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
    const vp = state.vp, H = renderer.height;
    const ctrl = e.ctrlKey || e.metaKey;
    let handled = true;
    if (ctrl) {
      switch (e.key.toLowerCase()) {
        case 'n': newDocument(); break;
        case 'o': openDocument(); break;
        case 's': saveDocument(e.shiftKey); break;
        case 'z': if (e.shiftKey) redo(); else undo(); break;
        case 'y': redo(); break;
        default: handled = false;
      }
    } else {
      switch (e.key) {
        case 'ArrowLeft': vp.timeOffset -= vp.timeWindow / (e.shiftKey ? 100 : 10); requestRender(); break;
        case 'ArrowRight': vp.timeOffset += vp.timeWindow / (e.shiftKey ? 100 : 10); requestRender(); break;
        case 'ArrowUp': vp.verticalPixelOffset -= Math.round(H / (e.shiftKey ? 100 : 10)); requestRender(); break;
        case 'ArrowDown': vp.verticalPixelOffset += Math.round(H / (e.shiftKey ? 100 : 10)); requestRender(); break;
        case 'PageUp': zoomTime(e.shiftKey ? 0.9 : 0.7); break;
        case 'PageDown': zoomTime(e.shiftKey ? 1.1 : 1.3); break;
        case 'Delete': deleteSelection(); break;
        case 'Escape': setMode('normal'); break;
        case '+': openAddDialog(); break;
        case '?': $('dlg-help').showModal(); break;
        default:
          if (e.shiftKey && !e.altKey && /^[sm]$/i.test(e.key)) {
            if (e.key.toLowerCase() === 's') commands.storeScale(); else commands.matchScale();
            break;
          }
          switch (e.key.toLowerCase()) {
            case 'x': commands.cross(); break;
            case 'm': commands.bars(); break;
            case 'l': commands.slope(); break;
            case 'p': openSpectrum(); break;
            case 'v': commands.videoOverlay(); break;
            case 'g': commands.signalGenerator(); break;
            case 'n': setMode('normal'); break;
            case 's': setMode('scale'); break;
            case 'z': setMode('zero'); break;
            case 't': setMode('timeshift'); break;
            case 'a': setMode('axis'); break;
            case 'f': commands.scaleToFitTime(); break;
            case 'o': openOptions(); break;
            default: handled = false;
          }
      }
    }
    if (handled) e.preventDefault();
  });

  // ------------------------------------------------------------------ drag and drop of files
  let dragDepth = 0;
  window.addEventListener('dragenter', e => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    plotArea.classList.add('drag-over');
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) plotArea.classList.remove('drag-over');
  });
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('drop', async e => {
    e.preventDefault();
    dragDepth = 0;
    plotArea.classList.remove('drag-over');
    const dt = e.dataTransfer;
    const files = [...(dt ? dt.files : [])];
    if (!files.length) return;
    // Handles must be requested before the first await, while the drop data is still accessible.
    const handlePromises = [...dt.items].filter(i => i.kind === 'file')
      .map(i => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
    const handles = await Promise.all(handlePromises);
    const handleFor = file => {
      const h = handles[files.indexOf(file)];
      return h && h.kind === 'file' && h.name === file.name ? h : null;
    };
    const fus = files.find(f => /\.fus$/i.test(f.name));
    if (fus) {
      if (confirmDiscard()) await openFusFile(fus, handleFor(fus));
      return;
    }
    if (files.length === 1) { openAddDialog(files[0], handleFor(files[0])); return; }
    const items = [];
    for (const file of files) items.push({ file, reader: await F.detectReader(file), handle: handleFor(file) });
    await loadDataFiles(items);
  });

  // ------------------------------------------------------------------ sidebar splitter
  (function () {
    const splitter = $('splitter'), sidebar = $('sidebar');
    let startX = 0, startW = 0;
    splitter.addEventListener('pointerdown', e => {
      startX = e.clientX;
      startW = sidebar.offsetWidth;
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
    });
    splitter.addEventListener('pointermove', e => {
      if (!splitter.hasPointerCapture(e.pointerId)) return;
      sidebar.style.width = Math.max(180, startW + e.clientX - startX) + 'px';
    });
    splitter.addEventListener('pointerup', e => {
      splitter.releasePointerCapture(e.pointerId);
      splitter.classList.remove('dragging');
    });
  })();

  // ------------------------------------------------------------------ data / properties splitter
  (function () {
    const splitter = $('hsplitter'), tree = $('tree'), props = $('props-wrap');
    const MIN_TREE = 80, MIN_PROPS = 60;
    let startY = 0, startH = 0;
    splitter.addEventListener('pointerdown', e => {
      startY = e.clientY;
      startH = tree.offsetHeight;
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
      e.preventDefault();
    });
    splitter.addEventListener('pointermove', e => {
      if (!splitter.hasPointerCapture(e.pointerId)) return;
      const max = Math.max(MIN_TREE, tree.offsetHeight + props.offsetHeight - MIN_PROPS);
      const h = Math.min(max, Math.max(MIN_TREE, startH + e.clientY - startY));
      tree.style.flex = `0 0 ${h}px`;
      props.style.flex = '1 1 0';
    });
    splitter.addEventListener('pointerup', e => {
      splitter.releasePointerCapture(e.pointerId);
      splitter.classList.remove('dragging');
    });
  })();

  overlay.tabIndex = 0;
  updateToolbar();
  updateTitle();
  buildTree();
  requestRender();
  refreshRecent();

  // Exposed for debugging and automated testing.
  F.app = { state, renderer, requestRender, loadDataFiles, openFusFile, serialise, select, buildTree, zoomTime, fitTime, undo, redo, refreshRecent };
})(window.Fuse = window.Fuse || {});
