// Generic CSV reader (port of CReaderTXT).
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, isComment, isNumeric, newCollection, addChannel, extractNameAndUnits, parseNumericRows, TIME_UNITS } = F.readerUtils;

  F.registerReader({
    id: 'ReaderCSV',
    name: 'Generic CSV',
    description: 'A generic CSV file reader where the first column is a time stamp, followed by any number of columns representing the data. ' +
      'Expects a header row and a units row (time in seconds), or a single header row with units in brackets, e.g. "Altitude (ft)".',
    binary: false,
    detect({ lines }) {
      const rows = lines.filter(l => !isComment(l));
      if (rows.length < 2) return 0;
      const first = rows[0].split(',');
      if (first.length < 2) return 0;
      const h = extractNameAndUnits(first[0]).name.toLowerCase();
      if (h !== 'time') return 0;
      const second = rows[1].split(',')[0].trim().toLowerCase();
      if (TIME_UNITS.includes(second)) return 80;
      if (isNumeric(second)) return 60;
      return 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      let i = 0;
      while (i < lines.length && isComment(lines[i])) i++;
      if (i >= lines.length) throw new Error('Unrecognized file format!');

      const header = lines[i++].split(',').map(s => s.trim());
      while (header.length && header[header.length - 1] === '') header.pop();
      const unitRow = (lines[i] || '').split(',').map(s => s.trim());
      const first = extractNameAndUnits(header[0] || '');

      if (first.name.toLowerCase() !== 'time') {
        throw new Error("Could not find the name 'time' in the first column header.\nUnrecognized file format!");
      }

      let names, units, multiplier = 1000.0;
      if (TIME_UNITS.includes((unitRow[0] || '').toLowerCase())) {
        // Original format: header row followed by a units row.
        names = header;
        units = header.map((_, c) => unitRow[c] || '');
        i++;
      } else if (isNumeric(unitRow[0])) {
        // Header-only format: units embedded in the column names.
        const parsed = header.map(extractNameAndUnits);
        const counts = {};
        parsed.forEach(p => { counts[p.name] = (counts[p.name] || 0) + 1; });
        names = parsed.map(p => (counts[p.name] > 1 ? p.full : p.name));
        units = parsed.map(p => p.units);
        const tu = (units[0] || 's').toLowerCase();
        if (tu === 'ms') multiplier = 1.0;
        else if (!TIME_UNITS.includes(tu)) throw new Error("Could not find time units 'seconds' in the first column header.");
      } else {
        throw new Error("Could not find time units 'seconds' in the first column header.\nUnrecognized file format!");
      }

      const numColumns = names.length - 1;
      if (numColumns < 1) throw new Error('No data columns found.');
      const { times, cols } = parseNumericRows(lines, i, numColumns);
      if (!times.length) throw new Error('No data rows found.');

      const col = newCollection(manager, filename);
      const ds = col.addDataSet();
      ds.addProperty('label', 'DataSet 1', DataType.String);
      ds.addProperty('multiplier', String(multiplier), DataType.Double);
      ds.interpretProperties();
      ds.addSampleTimes(times);
      for (let c = 0; c < numColumns; c++) addChannel(ds, cols[c], names[c + 1], units[c + 1]);
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
