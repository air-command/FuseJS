// PerfectFlite Stratologger CF altimeter reader (port of CReaderStratoCF).
'use strict';
(function (F) {
  const { splitLines, isNumeric, newCollection, newDataSet, addChannel } = F.readerUtils;

  F.registerReader({
    id: 'ReaderStratoCF',
    name: 'Stratologger CF Altimeter',
    description: 'Stratologger CF Altimeter data from PerfectFlite (time, altitude, temperature, voltage).',
    binary: false,
    detect({ lines }) {
      const rows = lines.map(l => l.trim()).filter(l => l && l[0] !== '#').slice(0, 10);
      if (!rows.length) return 0;
      const ok = rows.every(r => {
        const t = r.split(/[\t ]+/);
        return t.length >= 4 && isNumeric(t[0]) && isNumeric(t[1]) && /^-?[0-9.]+F?$/i.test(t[2]) && isNumeric(t[3]);
      });
      return ok ? 85 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const t = [], alt = [], temp = [], volt = [];
      for (let line of splitLines(text)) {
        line = line.trim();
        if (!line || line[0] === '#') continue;
        const tok = line.split(/[\t ]+/);
        if (tok.length < 4) continue;
        let tp = tok[2];
        if (/f$/i.test(tp)) tp = tp.slice(0, -1);
        const time = parseFloat(tok[0]);
        if (Number.isNaN(time)) continue;
        t.push(time); alt.push(parseFloat(tok[1])); temp.push(parseFloat(tp)); volt.push(parseFloat(tok[3]));
      }
      if (!t.length) throw new Error('No data rows found. Unrecognized file format!');
      const col = newCollection(manager, filename);
      const ds = newDataSet(col, 'DataSet 1', t);
      addChannel(ds, alt, 'Altitude', 'ft');
      addChannel(ds, temp, 'Temperature', 'F');
      addChannel(ds, volt, 'Voltage', 'V');
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
