// PerfectFlite Alt15K altimeter reader (.pfa): header lines followed by one altitude (ft above ground) per sample.
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, newCollection, newDataSet, addChannel } = F.readerUtils;

  const SAMPLE_RATE = 10;   // samples per second
  const DATA_MARKER = /^\*\*!!Data:/i;

  // Header keys shown as data set properties: [header key, property name, type].
  const HEADER_PROPS = [
    ['ground', 'ground elevation (ft)', DataType.Double],
    ['apogee', 'apogee (ft)', DataType.Double],
    ['numsamps', 'num samples', DataType.Integer],
    ['comments', 'comments', DataType.String]
  ];

  F.registerReader({
    id: 'ReaderPerfectFliteAlt15K',
    name: 'PerfectFlite Alt15K Altimeter',
    description: 'PerfectFlite Alt15K altimeter data (.pfa): altitude above ground sampled at 10 samples per second.',
    binary: false,
    detect({ lines, name }) {
      const first = (lines.find(l => l.trim()) || '').trim();
      if (/^PerfectFlite\s+Alt15K/i.test(first)) return 95;
      if (/\.pfa$/i.test(name || '') && lines.slice(0, 20).some(l => DATA_MARKER.test(l.trim()))) return 80;
      return 0;
    },
    load(text, filename, manager, viewportHeight) {
      const lines = splitLines(text);
      const header = {};
      const comments = [];
      let model = '';
      let i = 0, found = false, inComments = false;
      for (; i < lines.length; i++) {
        const line = lines[i].trim();
        if (DATA_MARKER.test(line)) { i++; found = true; break; }
        if (!line) continue;
        // Comments may span several free-text lines (possibly containing ':') up to the data marker.
        if (inComments) { comments.push(line); continue; }
        const colon = line.indexOf(':');
        if (colon === -1) { if (!model) model = line; continue; }
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (key === 'comments') { inComments = true; if (value) comments.push(value); continue; }
        header[key] = value;
      }
      if (!found) throw new Error('Missing "**!!Data:" marker. Unrecognized file format!');
      if (comments.length) header.comments = comments.join(' / ');

      const alt = [];
      for (; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const v = parseFloat(line);
        if (Number.isNaN(v)) continue;
        alt.push(v);
      }
      if (!alt.length) throw new Error('No altitude samples found in file.');

      const t = alt.map((_, k) => k / SAMPLE_RATE);
      const col = newCollection(manager, filename);
      const ds = newDataSet(col, model || 'DataSet 1', t);
      for (const [key, prop, type] of HEADER_PROPS) {
        const v = header[key];
        if (v == null || v === '') continue;
        if (type === DataType.String) ds.addProperty(prop, v, type);
        else if (Number.isFinite(parseFloat(v))) ds.addProperty(prop, String(parseFloat(v)), type);
      }
      ds.addProperty('sample rate (Hz)', String(SAMPLE_RATE), DataType.Double);
      addChannel(ds, alt, 'Altitude', 'ft');
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
