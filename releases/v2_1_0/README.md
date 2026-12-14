# FuseJS

A browser port of **Fuse**, the C++/MFC waveform viewer.

## Running

The app is static HTML/JS with no build step and no dependencies. You can:

- open `index.html` directly in a modern browser (Chrome, Edge, Firefox or Safari), or
- serve the folder with any static web server.

When the app is served from `http://localhost`, Chrome and Edge let **Save** write back to the same `.fus` file through the File System Access API. Other browsers download the file instead.

## Features

The port keeps the features of the original application:

- **Data tree**: collection → data set → channel. Tick boxes show or hide items. Selecting an item shows its properties, which can be edited in place. Click the `color` swatch to pick a colour.
- **Vertical scales**: each channel's vertical scale is shown by default. Click the small scale icon next to an item's tick box to hide or show it; on a data set or collection the icon applies to all its channels (a grey icon means some are hidden). Hidden scales free up their 50 px column and are left out of the cross-cursor readout. The setting is saved in `.fus` files as the channel property `showscale`. This is new in this port.
- **Readers**: Generic CSV, Event Strings, OpenRocket CSV, Eggtimer Quantum and Stratologger CF. This port adds a **PerfectFlite Alt15K (`.pfa`)** altimeter reader (altitude at 10 samples per second), a **Featherweight Raven (`.FIPa`)** binary flight log reader (axial accel at 400 Hz, lateral accel at 200 Hz, and baro, velocity, voltages, current and temperature at 20 Hz; the format was reverse engineered and is described at the top of `js/readers/raven-fipa.js`), a **Featherweight Blue Jay** CSV flight log reader (baro, accel, inertial navigation, tilt/roll and voltages at 50 Hz, plus flight state flags, per-channel deployment conditions and events) with a companion **Blue Jay summary** reader (flight statistics as properties, event times), a **HiPerDaq (`.hpd`)** stream log reader (high speed and expansion analog, digital and thermocouple channels, calibrated from the JSON configuration in the file, plus raw ADC counts; CRCs are checked) and a matching **HiPerDaq CSV** export reader, a **Stratologger CF (`.pf2`)** reader (flight summary header as properties), a **Water Rocket Simulator** CSV reader, a **WAV audio** reader and a **RockSim engine (`.rse`)** reader (thrust, propellant mass and CG curves) and a **RASP engine (`.eng`)** reader (thrust curve, plus a propellant mass curve estimated from the impulse delivered). The reader is detected from the file contents automatically, and you can override it.
- **Menus**: File, Edit, View, Scale, Tools and Help drop-down menus. Options that can be turned on together (Cross Cursor, Measure Bars, Slope) show a tick when on. The exclusive edit mode is picked from the **Mode** combo box.
- **Undo / redo** (new in this port): *Edit → Undo* (**Ctrl+Z**) and *Edit → Redo* (**Ctrl+Y** or **Ctrl+Shift+Z**) cover every change to the data: adding data, deleting, cloning and filters, generating signals, property edits, show/hide, edit-mode drags, Scale Selected, Match Scale and Shift+wheel vertical zoom. Each step snapshots the tree structure and display settings while sharing the sample arrays, so it uses very little memory. The last 100 steps are kept. Panning and zooming in time are not undo steps.
- **Edit modes**: Scale, Zero, Time Shift and Axis. Right-drag applies the mode to the selected item and all of its children.
- **Measuring**: cross cursor with per-channel value readouts, measurement bars (Shift + drag), and slope between the bars.
- **Scaling**: Scale Selected, Fit Time, and Store / Match Scale (**Shift+S** / **Shift+M**).
- **Clone**: clones a channel through a **node graph** of filters (Moving Window Average, Unit Conversion, Derivative, Integral, Combine Channels, Time Stretch), similar to colour-grading nodes in DaVinci Resolve. Add filter nodes from the palette, drag connections between nodes or from the list of waveforms onto node inputs, and click a node to open its filter dialog. Each filter has its own colour and symbol, and each node shows a short summary, its stage number and a preview of its result; a chain strip lists the stages in order. The graph is saved with the resulting channel in the `.fus` file (`nodegraph`), so it can be reopened to update the channel in place or to make a new channel. Unit conversions are grouped by type (length, mass, force, speed, acceleration, pressure, temperature, impulse, time, other), and you can also enter a custom factor and offset.
- **Combine Channels** (new in this port): combines the cloned channel with other channels that you tick or connect in the node graph, from any data set. The operations are average, add, subtract (this − others), multiply, divide (this ÷ others), minimum, maximum, and magnitude √(Σx²), for example the total acceleration from a 3-axis sensor.
  - The result uses the sample times of the cloned channel. Other channels are resampled onto them (by linear interpolation or nearest sample, allowing for time shifts), so channels can have different sample rates and durations. To keep the most detail, clone the channel with the highest sample rate.
  - Values are combined as displayed, after the `zero` offset and `conversion` factor. Where a channel has no data, you can combine the channels that do have data (the default for average, minimum and maximum), leave a gap (the default for the other operations), or treat the missing values as 0.
  - Treating missing values as 0 makes the result cover the full length of all the channels. If that goes beyond the cloned channel's time range, extra samples are added at its sample interval and the result is put in a new data set, "*name* (combined)".
- **Calculus filters** (new in this port): both use the real sample times, so irregular sampling is handled correctly.
  - **Derivative (d/dt)** gives the rate of change per second, using the least-squares slope over an odd window of samples. A 3-sample window is a central difference; wider windows reduce noise. Examples: altitude → velocity → acceleration.
  - **Integral (∫dt)** is a cumulative trapezoidal integral. You can first subtract a baseline (the mean of the first N seconds, or a fixed value) to remove sensor bias, and you can set an initial value. Examples: acceleration → velocity → altitude, and thrust → impulse. The total is recorded in the new channel's `filter` property.
  - New units are chosen automatically, simplifying where possible: `m` → `m/s` → `m/s²` for the derivative, `m/s²` → `m/s` for the integral, and `N` → `N·s`. You can override them.
- **Spectrum (FFT)**: *View → Spectrum (FFT)…*, the **FFT** button or **P** shows the frequency spectrum of the selected channel. You can analyse the visible window, the span between the measure bars or the whole channel. The spectrum is a Welch-averaged, windowed peak-amplitude spectrum (Hann, Hamming, Blackman, Flat top or Rectangular window) with linear or dB amplitude and a linear or log frequency axis. The strongest peaks are listed, hovering reads off values, and the spectrum can be exported as CSV. Irregularly sampled data and gaps are resampled onto a uniform grid first. This is new in this port.
- **Signal generator** (new in this port): *Tools → Signal Generator…*, the **∿ Gen** button above the data tree or **G** builds a signal from a stack of layers with a live, zoomable preview and statistics, and adds it as a channel.
  - **Layer types**: sine, square (duty, PolyBLEP band-limiting), triangle/sawtooth (symmetry), trapezoid pulse train, rectified sine, harmonic series (band-limited); chirp (linear/log/quadratic, once/repeat/ping-pong), AM, FM, tone bursts; step, ramp, impulse, Gaussian/Ricker pulse, damped sine, exponential, sinc; white, pink, brown, blue, violet, band-limited (Butterworth), impulse/spike, random-telegraph and smooth-drift noise (seeded, RMS levels); constant, an **imported channel** (resampled onto the signal's sample times), and a **formula** of `t`, `x` (the layers above), etc. parsed by a built-in expression parser (no `eval`).
  - Each layer is combined with the layers above by add, subtract, multiply, divide, min, max or replace, can be limited to a time window, and has an **editable amplitude envelope** (click/drag/double-click points; linear, smooth, exponential or step shapes; presets, ADSR, optional repeat period).
  - **Combining with imported data**: generate on the sample times of a loaded channel so the result goes into the same data set, and use an imported-channel layer to add noise to, modulate, gate or fade real data.
  - An output stage normalises, applies gain and offset, clips and quantises. Warnings flag clipping and aliasing. Signals can be exported as CSV, settings saved as presets (in `localStorage`), and a generated channel stores its settings in its `generator` property so it can be reopened and updated later. Creating and updating can be undone.
- **Files**: open and save `.fus` files (the same JSON format as the C++ app). Save View exports a PNG. You can also drag and drop data or `.fus` files onto the plot.
- **Recent files** (new in this port): the File menu lists the 10 most recently used `.fus` documents and data files, and when nothing is loaded they also appear in the middle of the plot. Data files are re-added with the reader used last time. The list is kept in IndexedDB (`js/recent.js`). Where the File System Access API is available (Chrome, Edge), it stores file handles, so a reopened file is read fresh from disk and Save writes back to a reopened `.fus` file. Otherwise it stores a copy of each file, up to 32 MB. Files that have gone missing can be removed from the list when you try to open them.
- **Video overlay export** (new in this port): *File → Export Video Overlay…* or **V** exports transparent PNG frames that show channels animated over a video, either as label/value pairs or as graphs with a moving pip. Elements are dragged and resized on a live preview with snapping guides, and each has its own font, background colour/opacity and drop shadow. The frame size (default Full HD), frame rate and range (entire timeline, visible window or between the measure bars) are configurable. Frames are rendered and PNG-encoded in a pool of Web Workers (`OffscreenCanvas`) so the UI never blocks, and are written to a folder (Chrome/Edge) or a ZIP download. The layout and settings are stored in the `.fus` file under `videooverlay`.
- **Keyboard shortcuts**: listed under **Help**.
- **User guide**: [`help.html`](help.html), also opened from *Help → User Guide*.

## Rendering performance

Waveforms are drawn on a 2D canvas using these techniques:

1. **Visible range only**: binary search on the sorted sample times selects the samples that are on screen.
2. **Min/max level-of-detail pyramid**: each channel has a lazily built pyramid with a ×4 reduction per level. When there are more samples than pixels, the coarsest level that still has at least two buckets per pixel is used. Each channel is then drawn as a min/max envelope with about 2 vertices per pixel column, so the cost depends on the screen width, not on the number of samples.
3. **Two canvas layers**: waveforms, grids and axes are on a base layer. Cursor, measurement bars and slope are on an overlay, so moving the mouse never redraws the waveforms.
4. **Batched drawing**: drawing is coalesced with `requestAnimationFrame`. Each channel is stroked as a single path.

The status bar shows the time and vertex count of the last base-layer render.

## Code layout

| File | Purpose | C++ origin |
|------|---------|------------|
| `js/model.js` | Properties, DataChannel / DataSet / DataCollection / DataManager, `.fus` import and export | `FProperty`, `Data*`, `DataManager` |
| `js/readers/common.js` | Shared reader helpers, reader registry (`F.registerReader`) and auto-detection | `ReaderFactory` |
| `js/readers/*.js` | One file per file-type reader; add a new reader by creating a file here and a `<script>` tag in `index.html` | `Readers/*` |
| `js/filters.js` | Clone filters | `Filters/*` |
| `js/nodegraph.js` | Clone filter node graph: model, evaluation, `.fus` persistence and editor UI | (new) |
| `js/spectrum.js` | FFT / Welch spectrum analysis and the Spectrum dialog | (new) |
| `js/siggen-engine.js` | Signal generator engine: layer types, noise, envelopes, expression parser (no DOM) | (new) |
| `js/siggen.js` | Signal Generator dialog: layers, envelope editor, preview, presets | (new) |
| `js/video-overlay.js` | Video overlay layout editor and PNG frame export (Web Worker pool, folder / ZIP writers) | (new) |
| `js/recent.js` | Recent files list in IndexedDB (file handles, or file copies as a fallback) | (new) |
| `js/renderer.js` | Canvas drawing of plots, scales, time axis and overlays | `ViewPort`, `DataChannel::Draw*`, `FuseView::Draw` |
| `js/app.js` | UI, commands, mouse and keyboard handling, documents | `FuseView`, `FuseDoc`, `MainFrm`, dialogs |

## Differences from the C++ version

- Sample times are kept as floating-point milliseconds rather than integers, so high-rate data such as audio stays accurate.
- Zero mode moves the waveform by the same distance as the mouse. This was a TODO in the original.
- Edit operations on a data set or collection (scale, zero, axis, match scale) apply to all of its channels.
- Empty CSV cells are shown as gaps instead of shifting the columns.
- The Generic CSV reader also accepts files that have a single header row with units in brackets (for example Featherweight Raven exports such as `H128_Sideshow2.csv`).
- Options include anti-aliased lines, the mouse-wheel zoom direction, and the plot background and time marker line colours, the vertical scale background opacity, and the plot text size (Normal up to +3 px), with Light Mode, Grey Mode and Dark Mode presets. By default the wheel behaves as in the original: wheel up zooms out.
