// WAV audio reader: PCM (8/16/24/32 bit) or IEEE float, any number of channels.
'use strict';
(function (F) {
  const { DataType } = F;
  const { newCollection, addChannel } = F.readerUtils;

  F.registerReader({
    id: 'ReaderWAV',
    name: 'WAV Audio',
    description: 'PCM (8/16/24/32 bit) or floating point WAV audio files, mono or multi-channel. Every sample is kept.',
    binary: true,
    detect({ bytes }) {
      if (bytes && bytes.length >= 12) {
        const s = String.fromCharCode(...bytes.subarray(0, 4)) + String.fromCharCode(...bytes.subarray(8, 12));
        if (s === 'RIFFWAVE') return 100;
      }
      return 0;
    },
    load(buffer, filename, manager, viewportHeight) {
      const dv = new DataView(buffer);
      const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
      if (buffer.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a RIFF/WAVE file.');
      let fmt = null, dataOff = -1, dataLen = 0, off = 12;
      while (off + 8 <= buffer.byteLength) {
        const id = tag(off), size = dv.getUint32(off + 4, true), body = off + 8;
        if (id === 'fmt ') {
          let format = dv.getUint16(body, true);
          const bits = dv.getUint16(body + 14, true);
          if (format === 0xFFFE && size >= 26) format = dv.getUint16(body + 24, true);
          fmt = { format, channels: dv.getUint16(body + 2, true), rate: dv.getUint32(body + 4, true), blockAlign: dv.getUint16(body + 12, true), bits };
        } else if (id === 'data') {
          dataOff = body;
          dataLen = Math.min(size, buffer.byteLength - body);
          break;
        }
        off = body + size + (size & 1);
      }
      if (!fmt) throw new Error('WAV file has no format chunk.');
      if (dataOff < 0) throw new Error('WAV file has no data chunk.');
      if (fmt.format !== 1 && fmt.format !== 3) throw new Error(`Unsupported WAV encoding (format ${fmt.format}). Only PCM and IEEE float are supported.`);
      const bytesPer = fmt.bits / 8;
      if (![1, 2, 3, 4, 8].includes(bytesPer) || !fmt.channels || !fmt.rate) throw new Error(`Unsupported WAV sample size: ${fmt.bits} bits.`);

      const frames = Math.floor(dataLen / fmt.blockAlign);
      const chans = [];
      for (let c = 0; c < fmt.channels; c++) chans.push(new Float64Array(frames));
      const isFloat = fmt.format === 3;
      for (let i = 0, p = dataOff; i < frames; i++, p += fmt.blockAlign) {
        for (let c = 0, q = p; c < fmt.channels; c++, q += bytesPer) {
          let v;
          if (isFloat) v = bytesPer === 8 ? dv.getFloat64(q, true) : dv.getFloat32(q, true);
          else if (bytesPer === 1) v = dv.getUint8(q) - 128;
          else if (bytesPer === 2) v = dv.getInt16(q, true);
          else if (bytesPer === 3) { v = dv.getUint8(q) | (dv.getUint8(q + 1) << 8) | (dv.getInt8(q + 2) << 16); }
          else v = dv.getInt32(q, true);
          chans[c][i] = v;
        }
      }
      const times = new Float64Array(frames);
      const msPerSample = 1000 / fmt.rate;
      for (let i = 0; i < frames; i++) times[i] = i * msPerSample;

      const col = newCollection(manager, filename);
      col.addProperty('sample rate', String(fmt.rate), DataType.Integer);
      col.addProperty('bits per sample', String(fmt.bits), DataType.Integer);
      const ds = col.addDataSet();
      ds.addProperty('label', 'Audio', DataType.String);
      ds.addProperty('multiplier', '1.0', DataType.Double);
      ds.interpretProperties();
      ds.setSampleTimesMs(times);
      const names = fmt.channels === 1 ? ['Mono'] : fmt.channels === 2 ? ['Left', 'Right'] : chans.map((_, c) => `Channel ${c + 1}`);
      chans.forEach((d, c) => addChannel(ds, d, names[c], 'amplitude', isFloat ? DataType.Double : DataType.Integer));
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
