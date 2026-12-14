// Water Rocket Simulator CSV export reader.
// Header: Time (s),Acceleration (m/s/s),Altitude (m),Velocity (m/s),Altitude (feet),Thrust (N)
'use strict';
(function (F) {
  const { splitLines, isComment, newCollection, newDataSet, addChannel, extractNameAndUnits, parseNumericRows } = F.readerUtils;

  const HEADER_RE = /^time\s*\(s\)\s*,\s*acceleration\s*\(m\/s\/s\)\s*,\s*altitude\s*\(m\)\s*,\s*velocity\s*\(m\/s\)/i;

  F.registerReader({
    id: 'ReaderWaterRocket',
    name: 'Water Rocket Simulator',
    description: 'Output from the Water Rocket Simulator (CSV with time, acceleration, altitude, velocity and thrust). ' +
      'The acceleration column is labelled m/s/s but holds values in g, so it is shown in g.',
    binary: false,
    detect({ lines }) {
      const first = lines.find(l => !isComment(l.trim()));
      return first && HEADER_RE.test(first.trim()) ? 90 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text).map(l => l.trim());
      const headerIdx = lines.findIndex(l => !isComment(l));
      if (headerIdx < 0 || !HEADER_RE.test(lines[headerIdx])) {
        throw new Error('Missing Water Rocket Simulator header line.\nUnrecognized file format!');
      }
      const parsed = lines[headerIdx].split(',').map(extractNameAndUnits);
      while (parsed.length && !parsed[parsed.length - 1].full) parsed.pop();

      const counts = {};
      parsed.forEach(p => { counts[p.name] = (counts[p.name] || 0) + 1; });

      const numColumns = parsed.length - 1;
      const { times, cols } = parseNumericRows(lines, headerIdx + 1, numColumns);
      if (!times.length) throw new Error('No data rows found.');

      const col = newCollection(manager, filename);
      const ds = newDataSet(col, 'DataSet 1', times);
      for (let c = 0; c < numColumns; c++) {
        const p = parsed[c + 1];
        const units = p.name.toLowerCase() === 'acceleration' && p.units === 'm/s/s' ? 'g' : p.units;
        addChannel(ds, cols[c], counts[p.name] > 1 ? `${p.name} (${p.units})` : p.name, units);
      }
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
