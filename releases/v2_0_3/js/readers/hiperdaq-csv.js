// Prime Digital Products HiPerDaq CSV export reader: the CSV the HiPerDaq charting page saves from an .hpd capture.
//
//   # HiPerDaq CSV Export
//   # Generated: 2026-12-12 04:54:14.669
//   # Experiment Title: <title>
//   # Description: <first line>          continuation lines of a multi-line description are not prefixed with '#'
//   # Run Number: 2
//   #
//   time_ms,<name> (<units>),...
//   0.000,-23.730934,798.143573
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, addChannel, extractNameAndUnits, parseNumericRows, repairTimes } = F.readerUtils;

  const SIGNATURE = /^#\s*HiPerDaq CSV Export/i;
  const TIME_HEADER = /^\s*time(?:_(\w+))?\s*(?:\((\w+)\))?\s*,/i;
  const MS_PER_UNIT = { ms: 1, s: 1000, sec: 1000, seconds: 1000, us: 0.001 };
  const META_PROPS = { 'experiment title': 'title', description: 'description', 'run number': 'run number', generated: 'generated' };

  F.registerReader({
    id: 'ReaderHiPerDaqCSV',
    name: 'HiPerDaq CSV',
    description: 'CSV files exported by the Prime Digital Products HiPerDaq charting page: a time column in ms followed by calibrated channels.',
    binary: false,
    detect({ lines }) {
      return lines.length && SIGNATURE.test(lines[0]) ? 100 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      if (!lines.length || !SIGNATURE.test(lines[0])) throw new Error('Not a HiPerDaq CSV export.');

      // "# Key: value" metadata, with un-prefixed lines continuing the previous value, up to the column header.
      const meta = [];
      let i = 1, header = null;
      for (; i < lines.length; i++) {
        const line = lines[i];
        const m = TIME_HEADER.exec(line);
        if (m) { header = { line, unit: (m[1] || m[2] || 's').toLowerCase() }; i++; break; }
        if (line.startsWith('#')) {
          const kv = /^#\s*([^:]+):\s?(.*)$/.exec(line);
          if (kv) meta.push([kv[1].trim(), kv[2].trim()]);
        } else if (meta.length && line.trim()) {
          meta[meta.length - 1][1] += '\n' + line.trim();
        }
      }
      if (!header) throw new Error('Could not find the time column header in the HiPerDaq CSV file.');
      const msPerUnit = MS_PER_UNIT[header.unit];
      if (!msPerUnit) throw new Error(`Unknown time unit "${header.unit}" in the HiPerDaq CSV file.`);

      const columns = header.line.split(',').slice(1).map(extractNameAndUnits);
      while (columns.length && !columns[columns.length - 1].full) columns.pop();
      if (!columns.length) throw new Error('No data columns found.');
      const { times, cols } = parseNumericRows(lines, i, columns.length);
      if (!times.length) throw new Error('No data rows found.');

      const ms = Float64Array.from(times, t => t * msPerUnit);
      const repaired = repairTimes(ms);

      const col = newCollection(manager, filename);
      for (const [key, value] of meta) {
        const prop = META_PROPS[key.toLowerCase()] || key.toLowerCase();
        col.addProperty(prop, value.replace(/\n/g, ' | '), DataType.String);
      }
      if (repaired) col.addProperty('timestamps repaired', String(repaired), DataType.Integer);

      const ds = col.addDataSet();
      ds.addProperty('label', 'Data', DataType.String);
      ds.addProperty('multiplier', '1.0', DataType.Double);
      ds.interpretProperties();
      ds.setSampleTimesMs(ms);
      const counts = {};
      columns.forEach(c => { counts[c.name] = (counts[c.name] || 0) + 1; });
      columns.forEach((c, k) => addChannel(ds, cols[k], counts[c.name] > 1 ? c.full : c.name, c.units));

      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
