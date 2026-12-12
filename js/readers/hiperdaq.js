// Prime Digital Products HiPerDaq reader (.hpd): the composite stream log written by the HiPerDaq firmware.
// See data_samples/rehiperdaq/HPD_FILE_FORMAT.md for the full specification.
//
//   "HPD1" | uint32 LE JSON length | UTF-8 JSON header (configuration + streamChannels selections) | packets until EOF
//   Packet: "###" | type u8 | payload length u16 LE | payload | CRC16-CCITT-FALSE over type+length+payload, u16 LE
//   0x01 high speed:      u16 seq, then records { u32 t_us, i32 analog[nA], [u8 digital bitmask, i32 derived[nD]] }
//   0x02 legacy digital:  records { u32 t_us, u8 bitmask }
//   0x03 exp. analog:     u16 seq, u8 count, records { u32 t_ms, i16 raw[n] }
//   0x04 exp. digital:    u16 seq, u8 count, records { u32 t_ms, u8 inputDevice[nIn], u8 outputDevice[nOut] }
//   0x05 thermocouples:   u16 seq, u8 count, records { u32 t_ms, i16 tempC_x10[n] }
//
// Analog values are converted with volts = (raw / gain - offset) / cpu (gain is 1 for expansion channels), then, when
// the channel's userCal is enabled, value = (volts - zeroOffsetVolts) * unitsPerVolt in userCal.units. This matches the
// HiPerDaq CSV export exactly. Raw ADC counts are also given in "(raw)" data sets.
'use strict';
(function (F) {
  const { DataType } = F;
  const { newCollection, addChannel, repairTimes } = F.readerUtils;

  const MAGIC = 'HPD1';
  const SYNC = 0x23;
  const FRAME_OVERHEAD = 8;   // sync(3) + type(1) + length(2) + crc(2)
  const T = { HS: 0x01, HS_DIGITAL: 0x02, EXP_ANALOG: 0x03, EXP_DIGITAL: 0x04, EXP_TC: 0x05 };
  const DIO_OUTPUT = 1, DIO_INPUT = 2;   // exp-dio-8 device "type"
  // Expansion timestamps further than this past the end of the high speed data are taken to be on another epoch.
  const EPOCH_TOLERANCE_MS = 60000;

  const CRC_TABLE = (() => {
    const t = new Uint16Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i << 8;
      for (let b = 0; b < 8; b++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF;
      t[i] = c;
    }
    return t;
  })();

  function crc16(bytes, start, end) {
    let c = 0xFFFF;
    for (let i = start; i < end; i++) c = ((c << 8) & 0xFFFF) ^ CRC_TABLE[((c >> 8) ^ bytes[i]) & 0xFF];
    return c;
  }

  function parseHeader(bytes) {
    if (bytes.length < 8 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== MAGIC) {
      throw new Error('Not a HiPerDaq HPD file (missing "HPD1" signature).');
    }
    const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    if (8 + len > bytes.length) throw new Error('The HPD file is truncated inside its JSON header.');
    // Not fatal: firmware can emit truncated UTF-8 sequences in unused string fields.
    const text = new TextDecoder('utf-8').decode(bytes.subarray(8, 8 + len));
    let json;
    try { json = JSON.parse(text); } catch (e) { throw new Error(`The HPD JSON header is invalid: ${e.message}`); }
    if (!json || typeof json !== 'object') throw new Error('The HPD JSON header is not an object.');
    return { json, dataStart: 8 + len };
  }

  // Finds every CRC-valid frame. Bad frames and stray bytes are skipped by re-synchronising one byte at a time.
  function scanPackets(bytes, start) {
    const packets = [];
    let p = start, crcErrors = 0, skipped = 0, truncated = false;
    while (p + FRAME_OVERHEAD <= bytes.length) {
      if (bytes[p] !== SYNC || bytes[p + 1] !== SYNC || bytes[p + 2] !== SYNC) { p++; skipped++; continue; }
      const type = bytes[p + 3], len = bytes[p + 4] | (bytes[p + 5] << 8);
      const end = p + 6 + len;
      if (end + 2 > bytes.length) { truncated = true; break; }
      if (crc16(bytes, p + 3, end) !== (bytes[end] | (bytes[end + 1] << 8))) { crcErrors++; p++; continue; }
      packets.push({ type, offset: p + 6, length: len });
      p = end + 2;
    }
    if (!truncated && p < bytes.length) skipped += bytes.length - p;
    return { packets, crcErrors, skipped, truncated };
  }

  // streamChannels arrays hold numeric ids or { id } objects; payload order is ascending id.
  function selection(json, key) {
    const arr = json.streamChannels && json.streamChannels[key];
    if (!Array.isArray(arr)) return [];
    const ids = arr.map(v => (v && typeof v === 'object' ? v.id : v)).map(Number).filter(Number.isInteger);
    return [...new Set(ids)].sort((a, b) => a - b);
  }

  const arr = v => (Array.isArray(v) ? v : []);
  const num = (v, d) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : d);

  // Analog channel definition -> { label, units, toValue(raw) } using gain/cpu/offset and the optional userCal.
  // The raw high speed counts include the PGA gain, which cpu and offset do not.
  function analogCal(def, fallbackName, useGain) {
    def = def || {};
    const cpu = num(def.cpu, 1) || 1, offset = num(def.offset, 0);
    const gain = useGain && num(def.gain, 1) > 0 ? num(def.gain, 1) : 1;
    const uc = def.userCal && def.userCal.enabled ? def.userCal : null;
    const upv = uc ? num(uc.unitsPerVolt, 1) : 1, zero = uc ? num(uc.zeroOffsetVolts, 0) : 0;
    const volts = raw => (raw / gain - offset) / cpu;
    return {
      label: String(def.name || fallbackName),
      units: String((uc ? uc.units : def.units) || ''),
      cpu, offset, gain, uc,
      toValue: uc ? raw => (volts(raw) - zero) * upv : volts
    };
  }

  // Signed 32-bit microsecond timestamps, unwrapped across 2^32 rollovers, in ms.
  function usTimeline(rawTimes, n, relative) {
    const t = new Float64Array(n);
    if (!n) return t;
    let acc = rawTimes[0] | 0;
    t[0] = acc;
    for (let i = 1; i < n; i++) { acc += (rawTimes[i] - rawTimes[i - 1]) | 0; t[i] = acc; }
    const origin = relative ? t[0] : 0;
    for (let i = 0; i < n; i++) t[i] = (t[i] - origin) / 1000;
    return t;
  }

  function decodeHighSpeed(dv, packets, json, info) {
    const aIds = selection(json, 'highSpeedAnalog'), dIds = selection(json, 'highSpeedDigital');
    const rec = 4 + 4 * aIds.length + (dIds.length ? 1 + 4 * dIds.length : 0);
    let total = 0;
    for (const pk of packets) {
      if (pk.length >= 2 && (pk.length - 2) % rec === 0) total += (pk.length - 2) / rec;
      else info.layoutErrors++;
    }
    const rawT = new Int32Array(total);
    const analog = aIds.map(() => new Float64Array(total));
    const mask = dIds.length ? new Uint8Array(total) : null;
    const derived = dIds.map(() => new Float64Array(total));
    let n = 0;
    for (const pk of packets) {
      if (pk.length < 2 || (pk.length - 2) % rec !== 0) continue;
      const count = (pk.length - 2) / rec;
      let o = pk.offset + 2;
      for (let s = 0; s < count; s++, n++) {
        rawT[n] = dv.getInt32(o, true); o += 4;
        for (let c = 0; c < aIds.length; c++, o += 4) analog[c][n] = dv.getInt32(o, true);
        if (mask) {
          mask[n] = dv.getUint8(o++);
          for (let c = 0; c < dIds.length; c++, o += 4) derived[c][n] = dv.getInt32(o, true);
        }
      }
    }
    return { n, rawT, aIds, dIds, analog, mask, derived };
  }

  function decodeLegacyDigital(dv, packets, info) {
    let total = 0;
    for (const pk of packets) {
      if (pk.length % 5 === 0) total += pk.length / 5;
      else info.layoutErrors++;
    }
    const rawT = new Int32Array(total), mask = new Uint8Array(total);
    let n = 0;
    for (const pk of packets) {
      if (pk.length % 5 !== 0) continue;
      for (let o = pk.offset, end = pk.offset + pk.length; o < end; o += 5, n++) {
        rawT[n] = dv.getInt32(o, true);
        mask[n] = dv.getUint8(o + 4);
      }
    }
    return { n, rawT, mask };
  }

  // Expansion packets (0x03..0x05): u16 seq, u8 count, count * { u32 t_ms, fields }.
  // alloc(total) sizes the caller's field arrays, then readFields(o, n) reads the fields of record n at offset o.
  function decodeExpansion(dv, packets, recBytes, info, alloc, readFields) {
    const ok = pk => pk.length >= 3 && pk.length === 3 + dv.getUint8(pk.offset + 2) * recBytes;
    let total = 0;
    for (const pk of packets) {
      if (ok(pk)) total += dv.getUint8(pk.offset + 2);
      else info.layoutErrors++;
    }
    alloc(total);
    const t = new Float64Array(total);
    let n = 0;
    for (const pk of packets) {
      if (!ok(pk)) continue;
      const count = dv.getUint8(pk.offset + 2);
      for (let s = 0, o = pk.offset + 3; s < count; s++, n++, o += recBytes) {
        t[n] = dv.getUint32(o, true);
        readFields(o + 4, n);
      }
    }
    return { n, t, total };
  }

  // Active expansion analog channels: flattened id = device index * 8 + channel position, installed devices only.
  function expAnalogChannels(json) {
    const devs = arr(json['exp-adc-8']);
    return selection(json, 'expAnalog').map(id => {
      const dev = devs[Math.floor(id / 8)];
      if (dev && num(dev.installed, 1) === 0) return null;
      const def = dev && arr(dev.channels)[id % 8];
      return { id, cal: analogCal(def, `Exp ADC ${Math.floor(id / 8)}.${id % 8}`) };
    }).filter(Boolean);
  }

  // Active expansion digital devices of one direction, in device order, with the selected bits of each.
  // A channel id is device * 8 + bit, where device indexes exp-dio-8, or the devices of that direction if the
  // indexed device has the other direction.
  function expDigitalDevices(json, key, type) {
    const all = arr(json['exp-dio-8']).map((dev, index) => ({ dev, index }));
    const ofType = all.filter(d => d.dev && (d.dev.type === undefined || +d.dev.type === type));
    const byDevice = new Map();
    for (const id of selection(json, key)) {
      const d = Math.floor(id / 8), bit = id % 8;
      let entry = all[d] && ofType.includes(all[d]) ? all[d] : ofType[d];
      if (!entry) entry = { dev: null, index: d };
      if (!byDevice.has(entry.index)) byDevice.set(entry.index, { ...entry, bits: [] });
      byDevice.get(entry.index).bits.push(bit);
    }
    return [...byDevice.values()].sort((a, b) => a.index - b.index);
  }

  // Thermocouple ids index exp-TC-4, like the other selections index their device configuration arrays.
  function thermocoupleChannels(json) {
    const defs = arr(json['exp-TC-4']);
    return selection(json, 'thermocouples').map(id => ({ id, label: String((defs[id] && defs[id].name) || `TC ${id}`) }));
  }

  const HEADER_PROPS = [
    ['experimentTitle', 'title'], ['experimentDescription', 'description'], ['experimentRunNumber', 'run number'],
    ['experimentTime', 'experiment time'], ['experimentStreamSampleRate', 'stream sample rate (Hz)'],
    ['experimentExpansionSampleRate', 'expansion sample rate (Hz)'], ['name', 'configuration'], ['creator', 'creator'],
    ['version', 'version'], ['mode', 'mode']
  ];

  F.registerReader({
    id: 'ReaderHiPerDaq',
    name: 'HiPerDaq (HPD)',
    description: 'Prime Digital Products HiPerDaq stream logs (.hpd): high speed analog and digital channels, expansion analog, digital and thermocouple channels, calibrated using the configuration stored in the file.',
    binary: true,
    detect({ bytes, name }) {
      if (bytes && bytes.length >= 8 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === MAGIC) return 100;
      if (/\.hpd$/i.test(name || '')) return 40;
      return 0;
    },
    load(buffer, filename, manager, viewportHeight) {
      const bytes = new Uint8Array(buffer);
      const dv = new DataView(buffer);
      const { json, dataStart } = parseHeader(bytes);
      const scan = scanPackets(bytes, dataStart);
      const byType = new Map();
      for (const pk of scan.packets) {
        if (!byType.has(pk.type)) byType.set(pk.type, []);
        byType.get(pk.type).push(pk);
      }
      const of = type => byType.get(type) || [];
      const info = { layoutErrors: 0, timeRepairs: 0 };
      const triggered = num(json.trigger && json.trigger.type, 0) !== 0;
      const streamRate = num(json.experimentStreamSampleRate, num(json.sampleRate, 0));
      const expRate = num(json.experimentExpansionSampleRate, 0);

      const col = newCollection(manager, filename);
      for (const [key, prop] of HEADER_PROPS) {
        if (json[key] === undefined || json[key] === null || json[key] === '') continue;
        col.addProperty(prop, String(json[key]).replace(/\r?\n/g, ' | '), DataType.String);
      }
      col.addProperty('trigger mode', triggered ? 'triggered' : 'free running', DataType.String);

      const addDataSet = (label, times, rate) => {
        info.timeRepairs += repairTimes(times);
        const ds = col.addDataSet();
        ds.addProperty('label', label, DataType.String);
        ds.addProperty('multiplier', '1.0', DataType.Double);
        ds.interpretProperties();
        ds.setSampleTimesMs(times);
        if (rate) ds.addProperty('sample rate (Hz)', String(rate), DataType.Double);
        return ds;
      };
      const addCalChannel = (ds, data, cal, extra) => {
        const ch = addChannel(ds, data, cal.label, cal.units);
        ch.addProperty('counts per unit', String(cal.cpu), DataType.Double);
        ch.addProperty('offset (counts)', String(cal.offset), DataType.Double);
        if (cal.uc) {
          ch.addProperty('units per volt', String(num(cal.uc.unitsPerVolt, 1)), DataType.Double);
          ch.addProperty('zero offset (V)', String(num(cal.uc.zeroOffsetVolts, 0)), DataType.Double);
        }
        for (const [k, v] of extra || []) ch.addProperty(k, String(v), DataType.String);
        return ch;
      };
      const bitChannel = (ds, mask, n, bit, label) => {
        const d = new Float64Array(n);
        for (let i = 0; i < n; i++) d[i] = (mask[i] >> bit) & 1;
        return addChannel(ds, d, label, 'state', DataType.Integer);
      };

      // High speed data, on the microsecond clock.
      let hsEndMs = null;
      if (of(T.HS).length) {
        const hs = decodeHighSpeed(dv, of(T.HS), json, info);
        if (hs.n) {
          const times = usTimeline(hs.rawT, hs.n, !triggered);
          hsEndMs = times[hs.n - 1];
          const defs = arr(json.adcMain && json.adcMain.channels);
          const cals = hs.aIds.map(id => analogCal(defs[id], `ADC ${id}`, true));
          const ds = addDataSet('High Speed', times, streamRate);
          hs.aIds.forEach((id, c) => {
            const raw = hs.analog[c], v = new Float64Array(hs.n), f = cals[c].toValue;
            for (let i = 0; i < hs.n; i++) v[i] = f(raw[i]);
            addCalChannel(ds, v, cals[c], [['ADC channel', id], ['gain', cals[c].gain]]);
          });
          const diDefs = arr(json['internal-di']);
          hs.dIds.forEach((id, c) => {
            const def = diDefs[id] || {};
            const label = String(def.name || `DI ${id}`);
            bitChannel(ds, hs.mask, hs.n, id, label);
            const cpu = num(def.cpu, 0), offset = num(def.offset, 0), raw = hs.derived[c];
            const v = cpu ? raw.map(x => (x - offset) / cpu) : raw;
            addChannel(ds, v, `${label} (derived)`, cpu ? String(def.units || '') : 'counts', cpu ? DataType.Double : DataType.Integer);
          });
          if (hs.aIds.length) {
            const rawDs = addDataSet('High Speed (raw)', times.slice(), streamRate);
            hs.aIds.forEach((id, c) => addChannel(rawDs, hs.analog[c], `${cals[c].label} (raw)`, 'counts', DataType.Integer));
          }
        }
      }

      if (of(T.HS_DIGITAL).length) {
        const lg = decodeLegacyDigital(dv, of(T.HS_DIGITAL), info);
        if (lg.n) {
          const ds = addDataSet('High Speed Digital', usTimeline(lg.rawT, lg.n, !triggered), streamRate);
          const diDefs = arr(json['internal-di']);
          let ids = selection(json, 'highSpeedDigital');
          if (!ids.length) ids = [0, 1, 2, 3, 4, 5, 6, 7];
          for (const id of ids) bitChannel(ds, lg.mask, lg.n, id, String((diDefs[id] && diDefs[id].name) || `DI ${id}`));
        }
      }

      // Expansion data, on the millisecond clock.
      const expSets = [];
      const expAnalog = expAnalogChannels(json);
      if (of(T.EXP_ANALOG).length && expAnalog.length) {
        const k = expAnalog.length, raw = [];
        const r = decodeExpansion(dv, of(T.EXP_ANALOG), 4 + 2 * k, info,
          total => { for (let c = 0; c < k; c++) raw.push(new Float64Array(total)); },
          (o, i) => { for (let c = 0; c < k; c++) raw[c][i] = dv.getInt16(o + 2 * c, true); });
        if (r.n) expSets.push({ kind: 'analog', ...r, raw });
      }
      const inputs = expDigitalDevices(json, 'expDigitalInput', DIO_INPUT);
      const outputs = expDigitalDevices(json, 'expDigitalOutput', DIO_OUTPUT);
      if (of(T.EXP_DIGITAL).length && inputs.length + outputs.length) {
        const devs = [...inputs, ...outputs], bytesOut = [];
        const r = decodeExpansion(dv, of(T.EXP_DIGITAL), 4 + devs.length, info,
          total => { for (let d = 0; d < devs.length; d++) bytesOut.push(new Uint8Array(total)); },
          (o, i) => { for (let d = 0; d < devs.length; d++) bytesOut[d][i] = dv.getUint8(o + d); });
        if (r.n) expSets.push({ kind: 'digital', ...r, devs, bytes: bytesOut, nIn: inputs.length });
      }
      const tcs = thermocoupleChannels(json);
      if (of(T.EXP_TC).length && tcs.length) {
        const k = tcs.length, vals = [];
        const r = decodeExpansion(dv, of(T.EXP_TC), 4 + 2 * k, info,
          total => { for (let c = 0; c < k; c++) vals.push(new Float64Array(total)); },
          (o, i) => { for (let c = 0; c < k; c++) vals[c][i] = dv.getInt16(o + 2 * c, true) * 0.1; });
        if (r.n) expSets.push({ kind: 'tc', ...r, vals });
      }

      if (expSets.length) {
        // Expansion timestamps are relative to the stream start unless they are clearly on another epoch.
        let first = Infinity;
        for (const s of expSets) first = Math.min(first, s.t[0]);
        const relative = triggered || (hsEndMs !== null && first <= hsEndMs + EPOCH_TOLERANCE_MS);
        const shift = relative ? 0 : first;
        for (const s of expSets) {
          const times = shift ? s.t.map(v => v - shift) : s.t;
          if (s.kind === 'analog') {
            const ds = addDataSet('Expansion Analog', times, expRate);
            const rawDs = addDataSet('Expansion Analog (raw)', times.slice(), expRate);
            expAnalog.forEach((ch, c) => {
              const f = ch.cal.toValue, v = s.raw[c].map(f);
              addCalChannel(ds, v, ch.cal, [['expansion channel', ch.id]]);
              addChannel(rawDs, s.raw[c], `${ch.cal.label} (raw)`, 'counts', DataType.Integer);
            });
          } else if (s.kind === 'digital') {
            const ds = addDataSet('Expansion Digital', times, expRate);
            s.devs.forEach((d, i) => {
              const names = arr(d.dev && d.dev.names), dir = i < s.nIn ? 'DI' : 'DO';
              for (const bit of d.bits) bitChannel(ds, s.bytes[i], s.n, bit, String(names[bit] || `${dir} ${d.index}.${bit}`));
            });
          } else {
            const ds = addDataSet('Thermocouples', times, expRate);
            tcs.forEach((tc, c) => addChannel(ds, s.vals[c], tc.label, '°C'));
          }
        }
      }

      if (!col.children().length) {
        manager.remove(col);
        if (info.layoutErrors) throw new Error('The HPD packets do not match the channels selected in the file header.');
        throw new Error('The HPD file contains no sample data.');
      }

      col.addProperty('packets', String(scan.packets.length), DataType.Integer);
      if (scan.crcErrors) col.addProperty('CRC errors', String(scan.crcErrors), DataType.Integer);
      if (scan.skipped) col.addProperty('skipped bytes', String(scan.skipped), DataType.Integer);
      if (scan.truncated) col.addProperty('truncated', 'last packet incomplete', DataType.String);
      if (info.layoutErrors) col.addProperty('mismatched packets', String(info.layoutErrors), DataType.Integer);
      if (info.timeRepairs) col.addProperty('timestamps repaired', String(info.timeRepairs), DataType.Integer);

      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
