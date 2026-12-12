// RASP engine file reader (.eng): ';' comments, then per motor a header line
// "code diameter(mm) length(mm) delays propellant(kg) total(kg) manufacturer" followed by "time(s) thrust(N)" points.
'use strict';
(function (F) {
  const { DataType } = F;
  const { splitLines, isNumeric, newCollection, newDataSet, addChannel } = F.readerUtils;

  function parseHeader(line) {
    const t = line.trim().split(/\s+/);
    if (t.length < 7 || isNumeric(t[0]) || ![1, 2, 4, 5].every(i => isNumeric(t[i]))) return null;
    return {
      code: t[0], dia: parseFloat(t[1]), len: parseFloat(t[2]), delays: t[3],
      propKg: parseFloat(t[4]), totalKg: parseFloat(t[5]), mfg: t.slice(6).join(' ')
    };
  }

  function stripComment(line) {
    const k = line.indexOf(';');
    return (k < 0 ? line : line.slice(0, k)).trim();
  }

  function parseMotors(text) {
    const motors = [];
    let comments = [], cur = null;
    for (const raw of splitLines(text)) {
      const trimmed = raw.trim();
      if (trimmed.startsWith(';')) {
        const c = trimmed.slice(1).trim();
        if (c) comments.push(c);
        continue;
      }
      const line = stripComment(raw);
      if (!line) continue;
      const toks = line.split(/\s+/);
      if (toks.every(isNumeric)) {
        if (!cur) throw new Error('RASP file has thrust data before a motor header line.');
        for (let i = 0; i + 1 < toks.length; i += 2) cur.points.push([parseFloat(toks[i]), parseFloat(toks[i + 1])]);
        continue;
      }
      const header = parseHeader(line);
      if (!header) throw new Error(`Unrecognised line in RASP file: "${line}"`);
      cur = { ...header, comments, points: [] };
      comments = [];
      motors.push(cur);
    }
    return motors;
  }

  F.registerReader({
    id: 'ReaderENG',
    name: 'RASP Engine (ENG)',
    description: 'RASP engine file (.eng) as used by RockSim, OpenRocket and ThrustCurve.org: thrust curves for one or more rocket motors.',
    binary: false,
    detect({ lines, name }) {
      const rows = lines.map(stripComment).filter(l => l);
      if (rows.length < 2 || !parseHeader(rows[0])) return 0;
      const data = rows.slice(1, 11);
      if (!data.every(r => r.split(/\s+/).every(isNumeric) || parseHeader(r))) return 0;
      return /\.eng$/i.test(name || '') ? 95 : 75;
    },
    load(text, filename, manager, viewportHeight) {
      const motors = parseMotors(text).filter(m => m.points.length);
      if (!motors.length) throw new Error('RASP file contains no motor thrust curves.');

      const col = newCollection(manager, filename);
      motors.forEach(m => {
        const pts = m.points.slice().sort((a, b) => a[0] - b[0]);
        if (pts[0][0] > 0) pts.unshift([0, 0]);   // RASP curves implicitly start at zero thrust
        const times = pts.map(p => p[0]);
        const thrust = Float64Array.from(pts, p => p[1]);

        // Cumulative impulse (trapezoidal); propellant is assumed to burn in proportion to impulse delivered.
        const impulse = new Float64Array(pts.length);
        let peak = thrust[0];
        for (let i = 1; i < pts.length; i++) {
          impulse[i] = impulse[i - 1] + 0.5 * (thrust[i] + thrust[i - 1]) * (times[i] - times[i - 1]);
          peak = Math.max(peak, thrust[i]);
        }
        const itot = impulse[impulse.length - 1];
        const burn = times[times.length - 1];
        const propG = m.propKg * 1000;

        const ds = newDataSet(col, [m.mfg, m.code].filter(Boolean).join(' '), times);
        const props = [
          ['manufacturer', m.mfg, DataType.String],
          ['code', m.code, DataType.String],
          ['delays', m.delays, DataType.String],
          ['diameter (mm)', m.dia, DataType.Double],
          ['length (mm)', m.len, DataType.Double],
          ['initial mass (g)', m.totalKg * 1000, DataType.Double],
          ['propellant mass (g)', propG, DataType.Double],
          ['total impulse (N s)', itot, DataType.Double],
          ['average thrust (N)', burn > 0 ? itot / burn : 0, DataType.Double],
          ['peak thrust (N)', peak, DataType.Double],
          ['burn time (s)', burn, DataType.Double]
        ];
        for (const [name, v, type] of props) ds.addProperty(name, type === DataType.String ? v : String(+v.toFixed(6)), type);
        if (m.comments.length) ds.addProperty('comments', m.comments.join(' / '), DataType.String);

        addChannel(ds, thrust, 'Thrust', 'N');
        if (itot > 0 && propG > 0) addChannel(ds, Float64Array.from(impulse, i => propG * (1 - i / itot)), 'Propellant Mass', 'g');
      });
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
