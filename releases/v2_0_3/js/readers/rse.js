// RockSim engine file reader (.rse): XML <engine-database> with one or more <engine> thrust curves.
'use strict';
(function (F) {
  const { DataType } = F;
  const { newCollection, newDataSet, addChannel } = F.readerUtils;

  // Engine attributes shown as data set properties: [xml attribute, property name, type].
  const ENGINE_PROPS = [
    ['mfg', 'manufacturer', DataType.String],
    ['code', 'code', DataType.String],
    ['Type', 'type', DataType.String],
    ['delays', 'delays', DataType.String],
    ['dia', 'diameter (mm)', DataType.Double],
    ['len', 'length (mm)', DataType.Double],
    ['initWt', 'initial mass (g)', DataType.Double],
    ['propWt', 'propellant mass (g)', DataType.Double],
    ['Itot', 'total impulse (N s)', DataType.Double],
    ['avgThrust', 'average thrust (N)', DataType.Double],
    ['peakThrust', 'peak thrust (N)', DataType.Double],
    ['burn-time', 'burn time (s)', DataType.Double],
    ['Isp', 'Isp (s)', DataType.Double],
    ['massFrac', 'mass fraction (%)', DataType.Double]
  ];

  // Channels taken from <eng-data> attributes: [attribute, label, units].
  const CHANNELS = [
    ['f', 'Thrust', 'N'],
    ['m', 'Propellant Mass', 'g'],
    ['cg', 'CG', 'mm']
  ];

  function num(el, name) {
    const v = el.getAttribute(name);
    return v == null || v.trim() === '' ? NaN : parseFloat(v);
  }

  F.registerReader({
    id: 'ReaderRSE',
    name: 'RockSim Engine (RSE)',
    description: 'RockSim engine file (.rse): thrust, propellant mass and CG curves for one or more rocket motors.',
    binary: false,
    detect({ lines, name }) {
      const head = lines.slice(0, 20).join('\n');
      if (/<engine-database\b/i.test(head)) return 95;
      if (/\.rse$/i.test(name || '') && /<engine\b/i.test(head)) return 80;
      return 0;
    },
    load(text, filename, manager, viewportHeight) {
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('RSE file is not valid XML.');
      const engines = Array.from(doc.getElementsByTagName('engine'));
      if (!engines.length) throw new Error('RSE file contains no <engine> entries.');

      const col = newCollection(manager, filename);
      let loaded = 0;
      engines.forEach((engine, idx) => {
        const rows = Array.from(engine.getElementsByTagName('eng-data'))
          .map(el => ({ t: num(el, 't'), vals: CHANNELS.map(([a]) => num(el, a)) }))
          .filter(r => Number.isFinite(r.t));
        if (!rows.length) return;
        rows.sort((a, b) => a.t - b.t);   // stable: keeps the order of points sharing a time

        const label = [engine.getAttribute('mfg'), engine.getAttribute('code')].filter(Boolean).join(' ') || `Engine ${idx + 1}`;
        const ds = newDataSet(col, label, rows.map(r => r.t));
        for (const [attr, prop, type] of ENGINE_PROPS) {
          const v = engine.getAttribute(attr);
          if (v != null && v !== '') ds.addProperty(prop, type === DataType.String ? v : String(parseFloat(v)), type);
        }
        const comments = engine.getElementsByTagName('comments')[0];
        if (comments && comments.textContent.trim()) {
          ds.addProperty('comments', comments.textContent.trim().replace(/\s*\r?\n\s*/g, ' / '), DataType.String);
        }
        CHANNELS.forEach(([attr, chLabel, units], c) => {
          if (rows.every(r => Number.isNaN(r.vals[c]))) return;
          addChannel(ds, Float64Array.from(rows, r => r.vals[c]), chLabel, units);
        });
        loaded++;
      });
      if (!loaded) throw new Error('RSE file contains no thrust curve data.');
      if (viewportHeight) col.autoScaleData(viewportHeight);
      return col;
    }
  });
})(window.Fuse);
