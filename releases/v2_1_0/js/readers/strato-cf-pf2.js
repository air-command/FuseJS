// PerfectFlite Stratologger CF reader for .pf2 files: "Key: value" header, a "Data: (col, ...)" line, then CSV rows.
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, newDataSet, addChannel, extractNameAndUnits, parseNumericRows } = F.readerUtils;

  const DATA_LINE = /^Data:\s*\((.*)\)\s*$/i;

  // Header keys kept as text even when they look numeric.
  const STRING_KEYS = new Set(['firmware', 'software', 'serial number']);

  // Unit suffixes used in the header values -> property units.
  const HEADER_UNITS = [
    [/^'\s*AGL$/i, 'ft AGL'],
    [/^'\s*MSL$/i, 'ft MSL'],
    [/^'$/, 'ft'],
    [/^sec(ond)?s?$/i, 's'],
    [/^amps?$/i, 'A'],
    [/^volts?$/i, 'V']
  ];

  // Default units for data columns that don't state them in the Data: line.
  const COLUMN_UNITS = { altitude: 'ft', velocity: 'ft/s', temperature: 'F', voltage: 'V' };

  // "5313' AGL" -> { value: 5313, units: 'ft AGL' }; returns null when the value isn't a number.
  function parseHeaderValue(text) {
    const m = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(text);
    if (!m) return null;
    const suffix = m[2].trim();
    if (!suffix) return { value: parseFloat(m[1]), units: '' };
    const hit = HEADER_UNITS.find(([re]) => re.test(suffix));
    return hit ? { value: parseFloat(m[1]), units: hit[1] } : null;
  }

  // Splits on commas that are not inside parentheses: "Time, Temperature (F)" -> ["Time", "Temperature (F)"].
  function splitColumns(text) {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of text) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  F.registerReader({
    id: 'ReaderStratoCFPf2',
    name: 'Stratologger CF Altimeter (PF2)',
    description: 'PerfectFlite Stratologger CF .pf2 export: flight summary header plus time, altitude, velocity, temperature and voltage.',
    binary: false,
    detect({ lines, name }) {
      const first = (lines.find(l => l.trim()) || '').trim();
      const hasData = lines.slice(0, 60).some(l => DATA_LINE.test(l.trim()));
      if (/^PerfectFlite\s+SLCF/i.test(first) && hasData) return 95;
      if (/\.pf2$/i.test(name || '') && hasData) return 80;
      return 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      const header = [];   // [key, value] in file order
      const comments = [];
      let model = '', columns = null, inComments = false, i = 0;
      for (; i < lines.length; i++) {
        const line = lines[i].trim();
        const dm = DATA_LINE.exec(line);
        if (dm) { columns = splitColumns(dm[1]); i++; break; }
        if (!line) continue;
        // Comments may span several free-text lines (possibly containing ':') up to the Data: line.
        if (inComments) { comments.push(line); continue; }
        const colon = line.indexOf(':');
        if (colon === -1) { if (!model) model = line; continue; }
        const key = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (/^comments$/i.test(key)) { inComments = true; if (value) comments.push(value); continue; }
        header.push([key, value]);
      }
      if (!columns || columns.length < 2) throw new Error('Missing "Data: (Time, ...)" line. Unrecognized file format!');

      const numColumns = columns.length - 1;
      const { times, cols } = parseNumericRows(lines, i, numColumns);
      if (!times.length) throw new Error('No data rows found in file.');

      const col = newCollection(manager, filename);
      const ds = newDataSet(col, model || 'DataSet 1', times);
      for (const [key, value] of header) {
        if (!value) continue;
        const prop = key.toLowerCase();
        const num = STRING_KEYS.has(prop) ? null : parseHeaderValue(value);
        if (!num) { ds.addProperty(prop, value, DataType.String); continue; }
        if (prop === 'numsamps') { ds.addProperty('num samples', String(num.value), DataType.Integer); continue; }
        const type = !num.units && Number.isInteger(num.value) ? DataType.Integer : DataType.Double;
        ds.addProperty(num.units ? `${prop} (${num.units})` : prop, String(num.value), type);
      }
      if (comments.length) ds.addProperty('comments', comments.join(' / '), DataType.String);

      for (let c = 0; c < numColumns; c++) {
        const { name, units } = extractNameAndUnits(columns[c + 1]);
        addChannel(ds, cols[c], name, units || COLUMN_UNITS[name.toLowerCase()] || '');
      }
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
