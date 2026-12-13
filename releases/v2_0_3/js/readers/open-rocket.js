// OpenRocket simulation CSV export reader (port of CReaderOpenRocket).
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, newDataSet, addChannel, extractNameAndUnits, parseNumericRows } = F.readerUtils;

  const EVENT_RE = /^# Event (.+?) occurred at t=([-+0-9.eE]+) seconds/;

  function mergeEvents(events) {
    const r2 = v => Math.round(v * 100) / 100;
    events.sort((a, b) => r2(a.time) - r2(b.time));
    const out = [];
    for (const e of events) {
      if (out.length && r2(out[out.length - 1].time) === r2(e.time)) out[out.length - 1].name += ' --- ' + e.name;
      else out.push({ ...e });
    }
    return out;
  }

  F.registerReader({
    id: 'ReaderOpenRocket',
    name: 'Open Rocket CSV',
    description: 'Output from Open Rocket simulation (CSV export with comments, field descriptions and flight events).',
    binary: false,
    detect({ lines }) {
      return lines.some(l => l.trim().startsWith('# Time') || EVENT_RE.test(l.trim())) ? 90 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text).map(l => l.trim());
      let names = null, units = null, headerIdx = -1;
      let events = [];
      lines.forEach((line, idx) => {
        const m = EVENT_RE.exec(line);
        if (m) { events.push({ name: m[1], time: parseFloat(m[2]) }); return; }
        if (headerIdx < 0 && line.startsWith('# Time')) {
          const parsed = line.slice(1).trim().split(',').map(extractNameAndUnits);
          names = parsed.map(p => p.name);
          units = parsed.map(p => p.units);
          headerIdx = idx;
        }
      });
      if (!names) throw new Error('Missing header line in CSV file.');
      events = mergeEvents(events);

      const numColumns = names.length - 1;
      const { times, cols } = parseNumericRows(lines, headerIdx + 1, numColumns);

      const col = newCollection(manager, filename);
      const ds = newDataSet(col, 'DataSet 1', times);
      for (let c = 0; c < numColumns; c++) addChannel(ds, cols[c], names[c + 1], units[c + 1]);

      if (events.length) {
        const evs = newDataSet(col, 'Events', events.map(e => e.time));
        addChannel(evs, events.map(e => e.name), 'Event Name', '', DataType.String);
      }
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
