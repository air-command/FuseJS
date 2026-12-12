// Eggtimer Quantum flight computer reader (port of CReaderQuantum).
'use strict';
(function (F) {
  const { splitLines, newCollection, newDataSet, addChannel, parseNumericRows } = F.readerUtils;

  function quantumUnits(name) {
    if (name === 'Alt' || name === 'FAlt') return 'feet';
    if (name === 'Veloc' || name === 'FVeloc') return 'feet / s';
    return '';
  }

  F.registerReader({
    id: 'ReaderQuantum',
    name: 'Eggtimer Quantum Flight Computer',
    description: 'Eggtimer Quantum flight computer from EggTimer Rocketry.',
    binary: false,
    detect({ lines }) {
      const h = (lines.find(l => l.trim()) || '').split(',').map(s => s.trim());
      return (h.length >= 2 && h[0] === 'T' && h.includes('Alt')) ? 85 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text).map(l => l.trim()).filter(l => l);
      if (!lines.length) throw new Error('File is empty or missing header.');
      const names = lines[0].split(',').map(s => s.trim());
      while (names.length && names[names.length - 1] === '') names.pop();
      if (names.length < 2) throw new Error('Not enough columns in header.');
      const numColumns = names.length - 1;
      const { times, cols } = parseNumericRows(lines, 1, numColumns);
      for (const c of cols) for (let i = 0; i < c.length; i++) if (Number.isNaN(c[i])) c[i] = 0;   // empty values -> 0
      const col = newCollection(manager, filename);
      const ds = newDataSet(col, 'DataSet 1', times);
      for (let c = 0; c < numColumns; c++) addChannel(ds, cols[c], names[c + 1], quantumUnits(names[c + 1]));
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
