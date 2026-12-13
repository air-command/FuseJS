// Shared reader infrastructure: helpers used by the individual readers, the reader registry and auto-detection.
// Each reader lives in its own file in js/readers/ and registers itself with F.registerReader(reader).
// Reader shape: { id, name, description, binary, detect(sample) -> score 0..100, load(content, filename, manager, viewportHeight) }
// load() throws an Error whose message is shown to the user when the file cannot be read.
'use strict';
(function (F) {
  const { DataType } = F;

  function splitLines(text) { return text.split(/\r\n|\n|\r/); }
  function isComment(line) { return line.length === 0 || line[0] === '#'; }
  function isNumeric(tok) { return tok != null && tok.trim() !== '' && Number.isFinite(parseFloat(tok)); }

  function newCollection(manager, filename) {
    const col = manager.addCollection();
    col.addProperty('label', filename, DataType.String);
    col.addProperty('filename', filename, DataType.String);
    return col;
  }

  function newDataSet(col, label, seconds) {
    const ds = col.addDataSet();
    ds.addProperty('label', label, DataType.String);
    ds.addProperty('multiplier', '1000.0', DataType.Double);
    ds.interpretProperties();
    ds.addSampleTimes(seconds);
    return ds;
  }

  function addChannel(ds, values, label, units, type = DataType.Double) {
    const ch = ds.addChannel();
    let n;
    if (type === DataType.String) n = ch.setStringData(values);
    else n = ch.setNumericData(values, type);
    ch.addProperty('label', label, DataType.String);
    ch.addProperty('units', units, DataType.String);
    ch.addProperty('scale', '1.0', DataType.String);
    ch.addRequiredProperties();
    ch.addProperty('num samples', String(n), DataType.String);
    ch.interpretProperties();
    ch.calculateMaxMin();
    return ch;
  }

  // "Altitude (feet)" -> { name: "Altitude", units: "feet" }; also strips surrounding [ ].
  function extractNameAndUnits(token) {
    let s = token.trim();
    if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1).trim();
    const a = s.indexOf('('), b = s.lastIndexOf(')');
    if (a !== -1 && b > a) return { name: s.slice(0, a).trim(), units: s.slice(a + 1, b).trim(), full: s };
    return { name: s, units: '', full: s };
  }

  const TIME_UNITS = ['s', 'sec', 'seconds'];

  // Parses rows of comma separated numbers into a time column + data columns.
  function parseNumericRows(lines, start, numColumns, separator = ',') {
    const cap = lines.length - start;
    const times = new Float64Array(cap);
    const cols = [];
    for (let c = 0; c < numColumns; c++) cols.push(new Float64Array(cap));
    let n = 0;
    for (let i = start; i < lines.length; i++) {
      const line = lines[i];
      if (isComment(line)) continue;
      const toks = line.split(separator);
      const t = parseFloat(toks[0]);
      if (Number.isNaN(t)) continue;
      times[n] = t;
      for (let c = 0; c < numColumns; c++) {
        const tok = toks[c + 1];
        cols[c][n] = tok === undefined ? NaN : parseFloat(tok);
      }
      n++;
    }
    return { times: times.subarray(0, n), cols: cols.map(c => c.subarray(0, n)) };
  }

  // Repairs isolated out-of-order timestamps (seen in real logs) by interpolating between their neighbours, in place.
  // Returns the number of samples changed.
  function repairTimes(t) {
    let fixes = 0;
    for (let i = 1; i < t.length; i++) {
      if (t[i] >= t[i - 1]) continue;
      if (i + 1 < t.length && t[i + 1] >= t[i - 1]) { t[i] = (t[i - 1] + t[i + 1]) / 2; fixes++; }
      else if (i >= 2 && t[i] >= t[i - 2]) { t[i - 1] = (t[i - 2] + t[i]) / 2; fixes++; }
    }
    return fixes;
  }

  // ----------------------------------------------------------------------- registry
  // Readers appear in the UI (and win detection ties) in registration order, i.e. script load order.
  const READERS = [];

  function registerReader(reader) {
    if (READERS.some(r => r.id === reader.id)) throw new Error(`Duplicate reader id: ${reader.id}`);
    READERS.push(reader);
    return reader;
  }

  // Suggest the most likely reader for a file from its name and first bytes.
  async function detectReader(file) {
    const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
    const text = new TextDecoder().decode(head);
    const lines = splitLines(text).slice(0, -1);   // drop a possibly truncated last line
    if (!lines.length && text) lines.push(text);
    const sample = { bytes: head, lines, name: file.name };
    let best = null, bestScore = 0;
    for (const r of READERS) {
      let s = 0;
      try { s = r.detect(sample); } catch (e) { s = 0; }
      if (s > bestScore) { best = r; bestScore = s; }
    }
    return best;
  }

  async function loadFile(reader, file, manager, viewportHeight) {
    const content = reader.binary ? await file.arrayBuffer() : await file.text();
    return reader.load(content, file.name, manager, viewportHeight);
  }

  F.readerUtils = {
    splitLines, isComment, isNumeric, newCollection, newDataSet, addChannel,
    extractNameAndUnits, parseNumericRows, repairTimes, TIME_UNITS
  };
  F.readers = READERS;
  F.registerReader = registerReader;
  F.getReader = id => READERS.find(r => r.id === id);
  F.detectReader = detectReader;
  F.loadFile = loadFile;
})(window.Fuse = window.Fuse || {});
