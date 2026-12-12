// Event strings reader (port of CReaderEventStr).
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, isNumeric, newCollection, newDataSet, addChannel } = F.readerUtils;

  F.registerReader({
    id: 'ReaderEventStr',
    name: 'Event Strings CSV/TXT',
    description: 'An event string reader that loads events at particular time stamps. Each line is: time (s), event text.',
    binary: false,
    detect({ lines }) {
      const rows = lines.filter(l => l.trim()).slice(0, 20);
      if (!rows.length) return 0;
      const ok = rows.every(r => {
        const k = r.indexOf(',');
        return k > 0 && isNumeric(r.slice(0, k)) && !isNumeric(r.slice(k + 1));
      });
      return ok ? 70 : 0;
    },
    load(text, filename, manager, viewportHeight) {
      const times = [], labels = [];
      for (const line of splitLines(text)) {
        if (!line.trim()) continue;
        const k = line.indexOf(',');
        const t = parseFloat(k >= 0 ? line.slice(0, k) : line);
        if (Number.isNaN(t)) continue;
        times.push(t);
        labels.push(k >= 0 ? line.slice(k + 1).trim() : '');
      }
      if (!times.length) throw new Error('No events found in the file.');
      const col = newCollection(manager, filename);
      const ds = newDataSet(col, 'DataSet 1', times);
      addChannel(ds, labels, 'Events', 'None', DataType.String);
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
