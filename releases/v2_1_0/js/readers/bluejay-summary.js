// Featherweight Blue Jay flight summary reader: the "BlJay_SN<serial>_summary_<date>_<time>.csv" file saved with each flight log.
//
//   Rocket Name,BlJay_SN2066
//   Firmware,b80a102 08/13/2026 13:40:00
//   Max Altitude,1050.05 feet
//   Launch time,12:11:03.597
//   Time to first burnout,1.1 sec
//   Time to Apo channel fire,10.9 sec
//   Landing Time,12:11:39.317
//   Direction of 1st motion,0.9999,0.0165,-0.0013
//
// Every line becomes a collection property. The "Time to ..." entries (seconds from liftoff) and the landing time give an
// Events data set on the same time base as the flight log, so it lines up when both files are loaded.
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, addChannel } = F.readerUtils;

  const SIGNATURE = /^Rocket Name,/i;
  const EVENTS = [
    [/^Time to first burnout$/i, 'Burnout'],
    [/^Time to Apo channel fire$/i, 'Apo fired'],
    [/^Time to main channel fire$/i, 'Main fired'],
    [/^Time to third channel fire$/i, '3rd fired'],
    [/^Time to fourth channel fire$/i, '4th fired'],
    [/^Time to gyro overload$/i, 'Gyro overload']
  ];

  const clockSeconds = s => {
    const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec((s || '').trim());
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : NaN;
  };

  function parseSummary(lines) {
    const entries = [];
    for (const line of lines) {
      const k = line.indexOf(',');
      if (k <= 0) continue;
      entries.push([line.slice(0, k).trim(), line.slice(k + 1).split(',').map(s => s.trim()).join(', ')]);
    }
    return entries;
  }

  F.registerReader({
    id: 'ReaderBlueJaySummary',
    name: 'Featherweight Blue Jay summary',
    description: 'Featherweight Blue Jay flight summary CSV: the flight statistics as properties, and the burnout, channel fire and landing times as events.',
    binary: false,
    detect({ lines }) {
      if (!lines.length || !SIGNATURE.test(lines[0])) return 0;
      return lines.some(l => /^(Firmware|Launch time|Time to first burnout),/i.test(l)) ? 100 : 60;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      if (!lines.length || !SIGNATURE.test(lines[0])) throw new Error('Not a Featherweight Blue Jay flight summary.');
      const entries = parseSummary(lines);
      const get = key => (entries.find(([k]) => k.toLowerCase() === key.toLowerCase()) || [])[1];

      const times = [0], labels = ['Liftoff'];
      for (const [key, value] of entries) {
        const ev = EVENTS.find(([re]) => re.test(key));
        const t = parseFloat(value);
        if (ev && t > 0) { times.push(t * 1000); labels.push(ev[1]); }
      }
      const landing = clockSeconds(get('Landing Time')) - clockSeconds(get('Launch time'));
      if (landing > 0) { times.push(landing * 1000); labels.push('Landing'); }

      const col = newCollection(manager, filename);
      for (const [key, value] of entries) col.addProperty(key.toLowerCase(), value, DataType.String);

      const order = times.map((_, i) => i).sort((a, b) => times[a] - times[b]);
      const ds = col.addDataSet();
      ds.addProperty('label', 'Events', DataType.String);
      ds.addProperty('multiplier', '1.0', DataType.Double);
      ds.interpretProperties();
      ds.setSampleTimesMs(order.map(i => times[i]));
      addChannel(ds, order.map(i => labels[i]), 'Events', 'None', DataType.String);

      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
