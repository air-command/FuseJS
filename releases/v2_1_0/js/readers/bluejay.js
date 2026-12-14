// Featherweight Blue Jay flight computer flight log reader: the CSV saved by the Blue Jay app ("BlJay_SN<serial> LR_<date>_<time>.csv").
//
//   Year,Month,Day,Time,Flight_Time_(s),Sync,Temperature_(F),Baro_Press_(atm),...,Apo_FER_Hex,...,Liftoff,Apogee,...,LT_AGL1,GT_AGL2,...
//   2026,10,24,12:11:01.701,-1.90,22,76.9,0.9844,...,8c9,...,0,0,...,1,0,...
//
// One row every 20 ms (50 samples per second). Flight_Time is seconds from liftoff (negative on the pad).
// The *_FER_Hex columns are hexadecimal fire enable registers. After the flight state flags (Liftoff .. Tilt Exceeded 90deg)
// come four repeated groups of deployment condition flags (LT_AGL1 .. Armed), one per pyro channel: Apo, Main, 3rd, 4th.
// Columns are found by name, so their order does not matter. Reserved columns are ignored.
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, addChannel } = F.readerUtils;

  const SIGNATURE = /^Year,Month,Day,Time,Flight_Time/i;
  const PYRO_GROUPS = ['Apo', 'Main', '3rd', '4th'];
  const GROUP_START = 'LT_AGL1';
  const TIME_COL = 'Flight_Time_(s)';
  const SKIP = /^(Year|Month|Day|Time|Sync|Reserved(_\d+)?)$/i;

  // Telemetry columns: header -> [label, units]. Unlisted numeric columns are added with units taken from "(...)".
  const TELEMETRY = {
    'Temperature_(F)': ['Temperature', 'F'],
    'Baro_Press_(atm)': ['Baro Pressure', 'atm'],
    'Baro_Altitude_ASL_(feet)': ['Altitude ASL (Baro)', 'ft'],
    'Baro_Altitude_AGL_(feet)': ['Altitude AGL (Baro)', 'ft'],
    Batt_Volts: ['Volts Battery', 'V'],
    Apo_Volts: ['Volts Pyro Apo', 'V'],
    Main_Volts: ['Volts Pyro Main', 'V'],
    'Axial Accel (Gs)': ['Axial Accel', 'G'],
    'Lateral Accel (Gs)': ['Lateral Accel', 'G'],
    Velocity_Up: ['Velocity Up', 'ft/s'],
    Velocity_DR: ['Velocity Downrange', 'ft/s'],
    Velocity_CR: ['Velocity Crossrange', 'ft/s'],
    Inertial_Altitude: ['Altitude (Inertial)', 'ft'],
    Inertial_DR_Position: ['Downrange Position (Inertial)', 'ft'],
    Inertial_CR_position: ['Crossrange Position (Inertial)', 'ft'],
    'Tilt_Angle_(deg)': ['Tilt Angle', 'deg'],
    'Future_Angle_(deg)': ['Future Tilt Angle', 'deg'],
    'Roll_Angle_(deg)': ['Roll Angle', 'deg']
  };

  // Flight state flags whose first 0 -> 1 transition becomes an event.
  const EVENT_FLAGS = {
    liftoff: 'Liftoff', burnout_coast: 'Burnout', apogee: 'Apogee', apo_fired: 'Apo fired', main_fired: 'Main fired',
    '3rd_fired': '3rd fired', '4th_fired': '4th fired', 'tilt exceeded 90deg': 'Tilt exceeded 90 deg'
  };

  const prettify = s => s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

  function classify(header) {
    const telemetry = [], hex = [], flags = [], groups = PYRO_GROUPS.map(() => []);
    let group = -1, time = -1;
    header.forEach((h, c) => {
      if (h === GROUP_START) group++;
      if (h === TIME_COL || /^Flight_Time/i.test(h)) { if (time < 0) time = c; return; }
      if (!h || SKIP.test(h)) return;
      if (group >= 0 && group < PYRO_GROUPS.length) groups[group].push(c);
      else if (/_FER_Hex$/i.test(h)) hex.push(c);
      else if (TELEMETRY[h]) telemetry.push(c);
      else if (/\(/.test(h)) telemetry.push(c);
      else flags.push(c);
    });
    return { time, telemetry, hex, flags, groups };
  }

  function parseRows(lines, start, width, hexCols) {
    const isHex = new Uint8Array(width);
    for (const c of hexCols) isHex[c] = 1;
    const cap = lines.length - start;
    const cols = Array.from({ length: width }, () => new Float64Array(cap));
    let n = 0, first = null;
    for (let i = start; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const toks = line.split(',');
      if (toks.length < 5) continue;
      if (!first) first = toks;
      for (let c = 0; c < width; c++) {
        const tok = toks[c];
        cols[c][n] = tok === undefined || tok.trim() === '' ? NaN : (isHex[c] ? parseInt(tok, 16) : parseFloat(tok));
      }
      n++;
    }
    return { cols: cols.map(c => c.subarray(0, n)), n, first };
  }

  F.registerReader({
    id: 'ReaderBlueJay',
    name: 'Featherweight Blue Jay CSV',
    description: 'Featherweight Blue Jay flight logs (CSV saved by the Blue Jay app): baro, accel, inertial navigation, tilt/roll, voltages, ' +
      'flight state flags and per-channel deployment conditions at 50 samples per second.',
    binary: false,
    detect({ lines }) {
      return lines.length && SIGNATURE.test(lines[0]) ? 100 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      if (!lines.length || !SIGNATURE.test(lines[0])) throw new Error('Not a Featherweight Blue Jay flight log.');
      const header = lines[0].split(',').map(s => s.trim());
      while (header.length && !header[header.length - 1]) header.pop();
      const layout = classify(header);
      if (layout.time < 0) throw new Error('Could not find the Flight_Time column in the Blue Jay flight log.');

      const { cols, n, first } = parseRows(lines, 1, header.length, layout.hex);
      if (!n) throw new Error('No data rows found.');
      const ms = Float64Array.from(cols[layout.time], t => Math.round(t * 1000));

      const col = newCollection(manager, filename);
      const serial = /BlJay_?(SN\d+)/i.exec(filename);
      if (serial) col.addProperty('serial number', serial[1], DataType.String);
      if (first) {
        const at = c => first[header.indexOf(c)];
        if (header.includes('Year')) col.addProperty('date', `${at('Year')}-${String(at('Month')).padStart(2, '0')}-${String(at('Day')).padStart(2, '0')}`, DataType.String);
        if (header.includes('Time')) col.addProperty('log start time', at('Time'), DataType.String);
      }
      const t0 = ms.indexOf(0);
      if (t0 >= 0 && header.includes('Time')) {
        const row = lines.slice(1).filter(l => l.trim())[t0];
        if (row) col.addProperty('liftoff time', row.split(',')[header.indexOf('Time')], DataType.String);
      }

      const addDataSet = (label, times) => {
        const ds = col.addDataSet();
        ds.addProperty('label', label, DataType.String);
        ds.addProperty('multiplier', '1.0', DataType.Double);
        ds.interpretProperties();
        ds.setSampleTimesMs(times);
        return ds;
      };

      const flight = addDataSet('Flight', ms);
      flight.addProperty('sample rate (Hz)', '50', DataType.Double);
      for (const c of layout.telemetry) {
        const h = header[c];
        const [label, units] = TELEMETRY[h] || (() => {
          const m = /^(.*?)_?\(([^)]*)\)\s*$/.exec(h);
          return m ? [prettify(m[1]), m[2]] : [prettify(h), ''];
        })();
        addChannel(flight, cols[c], label, units);
      }

      const state = addDataSet('Flight State', ms);
      for (const c of layout.hex) addChannel(state, cols[c], prettify(header[c].replace(/_Hex$/i, '')), 'hex', DataType.Integer);
      for (const c of layout.flags) addChannel(state, cols[c], prettify(header[c]), '', DataType.Integer);

      // Deployment condition groups; channels that are never armed and never set any condition are left out.
      layout.groups.forEach((cs, g) => {
        if (!cs.length || cs.every(c => cols[c].every(v => !v))) return;
        const ds = addDataSet(`${PYRO_GROUPS[g]} Conditions`, ms);
        for (const c of cs) addChannel(ds, cols[c], `${PYRO_GROUPS[g]} ${header[c]}`, '', DataType.Integer);
      });

      const evTimes = [], evLabels = [];
      for (const c of layout.flags) {
        const label = EVENT_FLAGS[header[c].toLowerCase()];
        if (!label) continue;
        const v = cols[c];
        for (let i = 1; i < n; i++) {
          if (v[i] && !v[i - 1]) { evTimes.push(ms[i]); evLabels.push(label); break; }
        }
      }
      if (evTimes.length) {
        const order = evTimes.map((_, i) => i).sort((a, b) => evTimes[a] - evTimes[b]);
        const events = addDataSet('Events', order.map(i => evTimes[i]));
        addChannel(events, order.map(i => evLabels[i]), 'Events', 'None', DataType.String);
      }

      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
