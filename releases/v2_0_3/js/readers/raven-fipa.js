// Featherweight Raven flight computer reader (.FIPa): the binary flight log saved by the Featherweight Interface Program.
//
// The format was reverse engineered from sample files; it is not officially documented.
//
//   Text header, CRLF lines:  #Component=Raven, #Style=..., #DateTime=..., #FlightNum=..., #FlightState=<tab separated>,
//                             #BinaryFormat 1.0, #R <firmware>, #D <firmware build date>, [#Axis 2], #Num 25, #den 20
//   Blocks:                   ':' + 256 data bytes + 1 byte checksum (sum of the 256 bytes, mod 256), repeated.
//   Trailer:                  #DONE
//
// Concatenated block data is a sequence of 64-byte frames, one every 50 ms. Unwritten flash (0xFF) ends the log.
//   Bytes 0..59:  10 records of 6 bytes, big endian. Record k (k = 0..9, 5 ms apart):
//                   uint32  bits 31..21 = axial accel sample A, bits 20..11 = lateral accel, bits 10..0 = axial sample B
//                           (2 axial samples per record -> 400 Hz; lateral -> 200 Hz)
//                   uint16  slow channel k (20 Hz): 0 current mA, 1..4 pyro Apogee/Main/3rd/4th mV, 5 status flags,
//                           6 battery mV, 7 temperature F x100, 8 pressure (25000 counts per atm), 9 velocity 0.1 ft/s (int16)
//   Bytes 60..61: uint16  apogee estimate in ft AGL (predicted during ascent, then the measured apogee)
//   Bytes 62..63: int16   baro velocity, ft/s
// One frame near the start (frame 5 in all samples) is a status frame instead: 16-bit words that repeat the numeric
// #FlightState fields, including the accelerometer calibration (word 24: gain with the sign giving the mounting
// orientation, word 25: axial zero count on the pad, word 28: lateral zero count). Its 50 ms of data is lost.
'use strict';
(function (F) {
  const { DataType } = F;
  const { newCollection, addChannel } = F.readerUtils;

  const FRAME_BYTES = 64;
  const BLOCK_BYTES = 256;
  const FRAME_MS = 50;
  const RECORDS = 10;
  const RECORD_MS = FRAME_MS / RECORDS;
  const AXIAL_MS = RECORD_MS / 2;
  const STATUS_FRAME = 5;
  const COUNTS_PER_ATM = 25000;
  const G_FT_S2 = 32.174;
  // Accel gain word -> ft/s^2 per count. Fitted so that integrated accel matches the Raven's own velocity channel.
  const GAIN_TO_FT_S2 = 1 / 3121;
  const DEFAULT_GAIN = 9100;

  // Header keys shown as data set properties: [header key, property name].
  const HEADER_PROPS = [
    ['Component', 'component'], ['Style', 'style'], ['DateTime', 'date time'], ['FlightNum', 'flight number'],
    ['R', 'firmware'], ['D', 'firmware date'], ['Axis', 'accel axes'], ['BinaryFormat', 'binary format']
  ];

  function isRavenHeader(bytes) {
    const head = String.fromCharCode(...bytes.subarray(0, Math.min(bytes.length, 32)));
    return /^#Component=Raven/i.test(head);
  }

  // "#Key=Value", "#Key\tValue" or "#Key Value" lines up to the first line starting with ':'.
  function parseHeader(bytes) {
    const header = {};
    let p = 0;
    while (p < bytes.length && bytes[p] === 0x23) {   // '#'
      let e = p;
      while (e < bytes.length && bytes[e] !== 0x0A) e++;
      const line = String.fromCharCode(...bytes.subarray(p + 1, e)).replace(/\r$/, '');
      const m = /^([^=\t ]+)[=\t ]?(.*)$/.exec(line);
      if (m) header[m[1]] = m[2].trim();
      p = e + 1;
    }
    return { header, dataStart: p };
  }

  // Numeric #FlightState fields after the "O" token; status frame word k equals field k.
  function flightStateFields(text) {
    if (!text) return null;
    const toks = text.split('\t').map(s => s.trim()).filter(Boolean);
    const o = toks.indexOf('O');
    if (o < 0) return null;
    const nums = toks.slice(o + 1).map(Number);
    return nums.every(Number.isFinite) ? nums : null;
  }

  function readBlocks(bytes, start) {
    const out = new Uint8Array(bytes.length);
    let n = 0, p = start, blocks = 0, badChecksums = 0;
    while (p + BLOCK_BYTES + 2 <= bytes.length && bytes[p] === 0x3A) {   // ':'
      let sum = 0;
      for (let i = p + 1; i <= p + BLOCK_BYTES; i++) sum += bytes[i];
      if ((sum & 0xFF) !== bytes[p + BLOCK_BYTES + 1]) badChecksums++;
      out.set(bytes.subarray(p + 1, p + 1 + BLOCK_BYTES), n);
      n += BLOCK_BYTES;
      blocks++;
      p += BLOCK_BYTES + 2;
    }
    return { data: out.subarray(0, n), blocks, badChecksums };
  }

  function findStatusFrame(dv, numFrames, fields) {
    if (fields) {
      for (let f = 0; f < Math.min(numFrames, 16); f++) {
        let ok = true;
        for (let k = 0; k < 6 && ok; k++) ok = dv.getInt16(f * FRAME_BYTES + k * 2) === ((fields[k] << 16) >> 16);
        if (ok) return f;
      }
    }
    return numFrames > STATUS_FRAME ? STATUS_FRAME : -1;
  }

  // Standard atmosphere altitude (ft) for a pressure in atm.
  const altitudeFt = atm => 145366.45 * (1 - Math.pow(atm, 0.190284));

  F.registerReader({
    id: 'ReaderRavenFIPa',
    name: 'Featherweight Raven (FIPa)',
    description: 'Featherweight Raven flight computer binary logs (.FIPa): axial accel at 400 Hz, lateral accel at 200 Hz, and baro, velocity, temperature, battery, pyro voltages and current at 20 Hz.',
    binary: true,
    detect({ bytes, name }) {
      if (!bytes || bytes.length < 16) return 0;
      if (isRavenHeader(bytes)) return 95;
      if (/\.fipa$/i.test(name || '') && bytes[0] === 0x23) return 70;
      return 0;
    },
    load(buffer, filename, manager, viewportHeight) {
      const bytes = new Uint8Array(buffer);
      const { header, dataStart } = parseHeader(bytes);
      if (bytes[dataStart] !== 0x3A) throw new Error('No Raven binary data found. Unrecognized file format!');
      const { data, blocks, badChecksums } = readBlocks(bytes, dataStart);
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

      let numFrames = Math.floor(data.length / FRAME_BYTES);
      for (let f = 0; f < numFrames; f++) {
        if (dv.getUint32(f * FRAME_BYTES) === 0xFFFFFFFF && dv.getUint32(f * FRAME_BYTES + 4) === 0xFFFFFFFF) { numFrames = f; break; }
      }
      const fields = flightStateFields(header.FlightState);
      const status = findStatusFrame(dv, numFrames, fields);
      const word = k => (status >= 0 ? dv.getInt16(status * FRAME_BYTES + k * 2) : (fields ? fields[k] : NaN));

      const frames = [];
      for (let f = 0; f < numFrames; f++) if (f !== status) frames.push(f);
      if (!frames.length) throw new Error('The Raven log contains no flight data.');

      let gain = word(24), axialZero = word(25), lateralZero = word(28);
      if (!gain) gain = DEFAULT_GAIN;
      if (!Number.isFinite(axialZero) || axialZero <= 0) axialZero = dv.getUint32(frames[0] * FRAME_BYTES) >>> 21;
      if (!Number.isFinite(lateralZero) || lateralZero <= 0) lateralZero = 512;
      const sign = gain < 0 ? -1 : 1;
      const gPerCount = Math.abs(gain) * GAIN_TO_FT_S2 / G_FT_S2;

      const nf = frames.length;
      const axT = new Float64Array(nf * RECORDS * 2), ax = new Float64Array(nf * RECORDS * 2);
      const latT = new Float64Array(nf * RECORDS), lat = new Float64Array(nf * RECORDS);
      const t = new Float64Array(nf);
      const slow = Array.from({ length: 12 }, () => new Float64Array(nf));
      let velPrev = 0, velUnwrapped = 0;
      for (let i = 0; i < nf; i++) {
        const f = frames[i], o = f * FRAME_BYTES, t0 = f * FRAME_MS;
        t[i] = t0;
        for (let k = 0; k < RECORDS; k++) {
          const w = dv.getUint32(o + k * 6), j = (i * RECORDS + k) * 2;
          axT[j] = t0 + k * RECORD_MS;
          axT[j + 1] = axT[j] + AXIAL_MS;
          ax[j] = 1 + sign * ((w >>> 21) - axialZero) * gPerCount;
          ax[j + 1] = 1 + sign * ((w & 0x7FF) - axialZero) * gPerCount;
          latT[i * RECORDS + k] = axT[j];
          lat[i * RECORDS + k] = (((w >>> 11) & 0x3FF) - lateralZero) * gPerCount;
          slow[k][i] = dv.getUint16(o + k * 6 + 4);
        }
        // The 16-bit velocity can wrap during long descents (accelerometer drift); unwrap it.
        const v = dv.getInt16(o + 58);
        if (i === 0) velUnwrapped = v;
        else velUnwrapped += ((v - velPrev + 32768) & 0xFFFF) - 32768;
        velPrev = v;
        slow[9][i] = velUnwrapped / 10;
        slow[10][i] = dv.getUint16(o + 60);
        slow[11][i] = dv.getInt16(o + 62);
      }

      const col = newCollection(manager, filename);
      const addDataSet = (label, times, rate) => {
        const ds = col.addDataSet();
        ds.addProperty('label', label, DataType.String);
        ds.addProperty('multiplier', '1.0', DataType.Double);
        ds.interpretProperties();
        ds.setSampleTimesMs(times);
        ds.addProperty('sample rate (Hz)', String(rate), DataType.Double);
        return ds;
      };

      const flight = addDataSet('Flight', t, 1000 / FRAME_MS);
      for (const [key, prop] of HEADER_PROPS) if (header[key]) flight.addProperty(prop, header[key], DataType.String);
      if (header.FlightState) flight.addProperty('flight state', header.FlightState.replace(/\t/g, ' '), DataType.String);
      flight.addProperty('axial zero (counts)', String(axialZero), DataType.Integer);
      flight.addProperty('lateral zero (counts)', String(lateralZero), DataType.Integer);
      flight.addProperty('accel gain', String(gain), DataType.Integer);
      flight.addProperty('blocks', String(blocks), DataType.Integer);
      if (badChecksums) flight.addProperty('checksum errors', String(badChecksums), DataType.Integer);

      const atm = slow[8].map(v => v / COUNTS_PER_ATM);
      const groundAlt = altitudeFt(atm[0]);
      const baroAlt = atm.map(p => (p > 0 ? altitudeFt(p) - groundAlt : NaN));
      const scaled = (k, div) => slow[k].map(v => v / div);
      addChannel(flight, atm, 'Baro', 'atm');
      addChannel(flight, baroAlt, 'Altitude (Baro)', 'ft AGL');
      addChannel(flight, slow[9], 'Velocity (Accel)', 'ft/s');
      addChannel(flight, slow[11], 'Velocity (Baro)', 'ft/s', DataType.Integer);
      addChannel(flight, slow[10], 'Apogee Estimate', 'ft AGL', DataType.Integer);
      addChannel(flight, scaled(6, 1000), 'Volts Battery', 'V');
      addChannel(flight, scaled(1, 1000), 'Volts Pyro Apogee', 'V');
      addChannel(flight, scaled(2, 1000), 'Volts Pyro Main', 'V');
      addChannel(flight, scaled(3, 1000), 'Volts Pyro 3rd', 'V');
      addChannel(flight, scaled(4, 1000), 'Volts Pyro 4th', 'V');
      addChannel(flight, scaled(0, 1000), 'Current Draw', 'A');
      addChannel(flight, scaled(7, 100), 'Temperature', 'F');
      addChannel(flight, slow[5], 'Status Flags', '', DataType.Integer);

      addChannel(addDataSet('Axial Accel', axT, 1000 / AXIAL_MS), ax, 'Axial Accel', 'G');
      addChannel(addDataSet('Lateral Accel', latT, 1000 / RECORD_MS), lat, 'Lateral Accel', 'G');

      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
