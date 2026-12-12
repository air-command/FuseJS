# HPD Composite File Format

## Status

This document describes the HPD (`.hpd`) composite binary format currently produced by the firmware and consumed by the charting webpage in this application.

The format is a stream of self-delimiting binary packets preceded by a JSON configuration header. Multi-byte integers are little-endian unless stated otherwise. There is no file-level footer or file-level checksum.

The format is implemented primarily by:

- `src/main.cpp`: creates the file, writes the header, and appends stream packets.
- `src/daqStreamHelpers.cpp`: builds packet frames and payloads.
- `include/daqStreamHelpers.h`: packet type identifiers and builder declarations.
- `resourcefiles/webpageCharting.html`: reads the header and scans packet frames.

## File Layout

```text
+----------------------+  offset 0
| Magic: "HPD1"       | 4 bytes
+----------------------+
| JSON length          | uint32 LE
+----------------------+
| UTF-8 JSON header    | JSON length bytes
+----------------------+
| Packet 0             | repeated until EOF
+----------------------+
| Packet 1             |
+----------------------+
| ...                  |
+----------------------+
```

The JSON header is not followed by padding. The first packet starts immediately after the final JSON byte.

## Fixed Header

### Magic

| Offset | Size | Type | Value |
|---:|---:|---|---|
| 0 | 4 | ASCII | `HPD1` |

The reader rejects files whose first four bytes are not exactly `HPD1`.

### JSON length

| Offset | Size | Type | Description |
|---:|---:|---|---|
| 4 | 4 | `uint32` LE | Number of UTF-8 bytes in the JSON header |

The firmware serializes the JSON document to a string, writes its byte length, and then writes exactly that many bytes.

The length is a byte count, not a character count. The firmware currently emits JSON through ArduinoJson and the browser decodes it as UTF-8.

## JSON Configuration Header

The header is a JSON object containing the captured experiment metadata and the device configuration needed to decode the following packets. The object is intentionally configuration-oriented rather than a separate rigid binary schema.

### Experiment fields

These fields are added when the firmware constructs the HPD logging header:

```json
{
  "experimentTitle": "Test",
  "experimentDescription": "Example capture",
  "experimentRunNumber": 3,
  "autoIncRunNumber": true,
  "experimentTime": "...",
  "experimentStreamSampleRate": 1000,
  "experimentExpansionSampleRate": 100
}
```

The charting page uses these fields as follows:

- `experimentTitle`: displayed title; falls back to `name`, then `Untitled`.
- `experimentDescription`: displayed description.
- `experimentRunNumber`: displayed run number; falls back to `0`.
- `autoIncRunNumber`: restores the auto-increment setting.
- `experimentStreamSampleRate` or `sampleRate`: selects the high-speed sample rate.
- `experimentExpansionSampleRate`: restores the expansion I/O rate when present.

### Stream channel selections

The firmware writes a `streamChannels` object containing arrays of selected numeric channel IDs:

```json
{
  "streamChannels": {
    "highSpeedAnalog": [0, 1],
    "highSpeedDigital": [0, 2],
    "expAnalog": [0, 3],
    "expDigitalInput": [0, 8],
    "expDigitalOutput": [0],
    "thermocouples": [1]
  }
}
```

These arrays define which channels were active for the capture and allow the reader to reconstruct the packet channel order. The browser accepts either numeric IDs or objects containing an `id` field for compatibility with alternate headers.

### Device configuration

The header also contains the relevant device configuration objects, including but not limited to:

- `adcMain.channels`: high-speed analog channel definitions.
- `internal-di`: high-speed digital channel definitions.
- `exp-adc-8`: expansion analog devices and channel definitions.
- `exp-dio-8`: expansion digital devices, type, names, and chart masks.
- `exp-TC-4`: expansion thermocouple channel definitions.
- `trigger`: trigger configuration.
- `logging`: logging configuration.
- `version`, `creator`, `name`, `mode`, `liveRate`, `expansionType`, `binaryFormatControl`, and `streamConfig`.

The charting page uses channel names, units, calibration values, `log` flags, installation state, device order, and expansion device type from these objects. New JSON properties may be added without changing the binary framing, provided the reader can still find the channel definitions it needs.

## Packet Framing

Every binary packet uses this frame:

| Field | Size | Description |
|---|---:|---|
| Sync | 3 bytes | `0x23 0x23 0x23` (`###`) |
| Type | 1 byte | Packet type identifier |
| Length | 2 bytes | Unsigned payload length, little-endian |
| Payload | `Length` bytes | Type-specific data |
| CRC16 | 2 bytes | CRC over `Type + Length + Payload`, low byte first |

The total frame size is:

```text
6 + Length + 2 bytes
```

The sync bytes are not included in the CRC. The CRC is initialized to `0xFFFF` and uses polynomial `0x1021`, processing each byte most-significant-bit first. The stored CRC is little-endian:

```text
crc = CRC16_CCITT_FALSE(Type || LengthLE || Payload, initial=0xFFFF)
frame_crc = uint16 LE
```

### Reader behavior

The current browser reader:

1. Scans for the three sync bytes.
2. Reads `Type` and `Length`.
3. Waits for the complete frame.
4. Passes the payload to the type-specific decoder.
5. Advances by the complete frame length.

The browser currently does **not** validate the CRC bytes. Writers and independent readers should still generate and validate CRCs according to the definition above.

A zero-length packet is not emitted by the current stream builders. The live WebSocket parser rejects zero-length packets and lengths greater than 4096; the offline HPD parser does not apply that same maximum-length check.

## Packet Type Registry

| Type | Symbol | Meaning | Written to HPD by current firmware | Decoded by charting page |
|---:|---|---|---|---|
| `0x01` | `DAQ_PACTYPE_HS_ANALOG` | Combined high-speed analog/digital samples | Yes | Yes |
| `0x02` | `DAQ_PACTYPE_HS_DIGITAL` | High-speed digital samples | Builder exists; not used by the current combined log path | Yes, with legacy layout |
| `0x03` | `DAQ_PACTYPE_LS_ANALOG` | Expansion analog samples | Yes | Yes, named `TYPE_EXP_ANALOG` |
| `0x04` | `DAQ_PACTYPE_LS_DIGITAL` | Expansion digital samples | Yes | Yes, named `TYPE_EXP_DIGITAL` |
| `0x05` | `DAQ_PACTYPE_EXP_TC` | Expansion thermocouple samples | Yes | Yes |
| `0x10` | `DAQ_PACTYPE_METADATA` | Packetized JSON metadata | Not currently written to the HPD file header/data path | Handler exists but currently does nothing |
| `0x11` | `DAQ_PACTYPE_STREAMLOG_METRICS` | Logging metrics | Not currently written to the HPD file | Yes, for live transport |
| `0x12` | `DAQ_PACTYPE_STREAM_METRICS` | Streaming metrics | Not currently written to the HPD file | Yes, for live transport |

The HPD file header is not packetized. It uses the separate fixed `HPD1 + uint32 length + JSON` structure described above.

## Packet Payloads

### Type `0x01`: combined high-speed samples

The payload begins with a packet sequence number:

| Offset | Size | Type | Description |
|---:|---:|---|---|
| 0 | 2 | `uint16` LE | Packet sequence number |
| 2 | variable | samples | Repeated sample records |

The active high-speed channel selection in the JSON header determines the record layout. For each packed sample:

```text
uint32 LE timestamp_us
int32  LE analog value       repeated for each selected HS analog channel
uint8       digital bitmask  present once if any HS digital channel is selected
int32  LE derived value      repeated for each selected HS digital channel
```

The field order is:

1. Timestamp.
2. Selected high-speed analog channels in ascending channel index/order.
3. One shared digital bitmask if at least one high-speed digital channel is selected.
4. Selected high-speed digital derived values in ascending channel index/order.

The analog and derived digital values are raw signed 32-bit values. The browser applies calibration and optional thermocouple conversion from the JSON channel definitions.

The timestamp is a signed 32-bit microsecond timeline when interpreted by the browser. In free-running mode the browser subtracts the first timestamp. In trigger mode the firmware writes timestamps relative to the trigger, and the browser preserves the zero-trigger timeline, including negative pre-trigger timestamps.

The payload length is:

```text
2 + sampleCount * (
    4
    + 4 * hsAnalogCount
    + (hsDigitalCount > 0 ? 1 : 0)
    + 4 * hsDigitalCount
)
```

The current firmware uses this combined packet for the high-speed log path and writes the complete framed packet directly to the file.

### Type `0x02`: high-speed digital packet

A legacy builder exists for this type. Its intended payload is documented in the source as:

```text
uint32 LE timestamp_us
uint8  digital value/bitmask per packed sample
```

The charting page's legacy decoder expects repeated records of exactly 5 bytes:

```text
uint32 LE timestamp_us
uint8       digital bitmask
```

The current firmware's combined high-speed packet (`0x01`) is the authoritative high-speed format for HPD files. Implementations should not use `0x02` unless they also preserve the exact 5-byte record contract and resolve the legacy builder's payload-length inconsistency.

### Type `0x03`: expansion analog samples

The payload layout is:

| Offset | Size | Type | Description |
|---:|---:|---|---|
| 0 | 2 | `uint16` LE | Packet sequence number |
| 2 | 1 | `uint8` | Number of samples in this packet |
| 3 | variable | samples | Repeated sample records |

Each sample is:

```text
uint32 LE timestamp_ms
int16  LE raw value      repeated for each active expansion analog channel
```

Channels are ordered by ascending flattened channel index. The flattened index is device order multiplied by 8 plus channel position. Only channels whose selection and installed flags are active are present in each record.

The browser converts each raw value using the channel's `cpu` and `offset` values:

```text
engineering_value = (raw_value - offset) / counts_per_unit
```

The packet payload length is:

```text
3 + sampleCount * (4 + 2 * activeAnalogChannelCount)
```

### Type `0x04`: expansion digital samples

The payload begins with:

| Offset | Size | Type | Description |
|---:|---:|---|---|
| 0 | 2 | `uint16` LE | Packet sequence number |
| 2 | 1 | `uint8` | Number of samples in this packet |
| 3 | variable | samples | Repeated sample records |

Each sample is:

```text
uint32 LE timestamp_ms
uint8  input device byte  repeated for active input devices, device order ascending
uint8  output device byte repeated for active output devices, device order ascending
```

Each device byte is a bitmask for that 8-bit expansion device. The browser maps each selected channel's `bitIndex` to the corresponding device byte. Input and output device sequences are separate; the header's `exp-dio-8` configuration and stream selections establish the device order.

The packet payload length is:

```text
3 + sampleCount * (4 + activeInputDeviceCount + activeOutputDeviceCount)
```

### Type `0x05`: thermocouple samples

The payload layout is:

| Offset | Size | Type | Description |
|---:|---:|---|---|
| 0 | 2 | `uint16` LE | Packet sequence number |
| 2 | 1 | `uint8` | Number of samples in this packet |
| 3 | variable | samples | Repeated sample records |

Each sample is:

```text
uint32 LE timestamp_ms
int16  LE temperature_x10_C  repeated for each active thermocouple channel
```

Thermocouple channels are ordered by ascending channel index. The browser converts each value to degrees Celsius by multiplying the signed integer by `0.1`.

The packet payload length is:

```text
3 + sampleCount * (4 + 2 * activeThermocoupleCount)
```

## Timestamp Rules

There are multiple clock domains in the format:

- High-speed samples use microseconds (`timestamp_us`) and are carried as signed 32-bit values by the browser.
- Expansion analog, expansion digital, and thermocouple samples use milliseconds (`timestamp_ms`) as unsigned 32-bit values on disk.
- Expansion timestamps are generated relative to the firmware expansion stream epoch. The browser compares them with the high-speed epoch when available and detects relative versus absolute timestamps using the existing heuristic.

The browser maintains separate epoch state for thermocouple, expansion analog, and expansion digital packets. A reader should not assume all packet types share the same raw timestamp origin; it should normalize them onto a common display timeline using the capture's stream metadata and the packet timestamp behavior.

## End of File and Partial Files

A valid file ends after the final complete packet. There is no terminator packet and no footer.

The browser stops scanning when fewer than 8 bytes remain or when a sync-prefixed frame claims bytes beyond EOF. It then finalizes any complete data already decoded. Consequently, a file truncated during the final packet may still load partially, but the incomplete packet is ignored.

The browser also resynchronizes by advancing one byte when the expected sync marker is not found. This makes it tolerant of stray bytes, but it does not replace CRC validation for a strict reader.

## Compatibility Guidance

For a new writer:

1. Write `HPD1`.
2. Write the exact UTF-8 JSON byte length as `uint32` little-endian.
3. Write the JSON bytes with no terminator or padding.
4. Append only complete framed packets.
5. Use the packet type and channel ordering rules above.
6. Compute CRC16 over `Type + LengthLE + Payload`, initialized to `0xFFFF`, and store it little-endian.
7. Keep the JSON channel selections synchronized with the packet payload channel order.

For a strict reader:

1. Validate `HPD1`.
2. Bounds-check the 4-byte header length before reading.
3. Decode exactly the declared UTF-8 byte count.
4. Validate every packet length against the remaining file size.
5. Validate CRC before decoding the payload.
6. Use the JSON header to determine channel counts, channel order, calibration, and expansion device order.

## Source Anchors

- Header writer: `src/main.cpp`, `streamLog.start` handler.
- Header JSON construction: `src/main.cpp`, `constructJsonDoc()`.
- Generic packet framing and CRC: `src/daqStreamHelpers.cpp`, `daqBuildPacket()` and `daqCrc16()`.
- High-speed packet builder: `src/daqStreamHelpers.cpp`, `daqBuildHSCombinedPacket()`.
- Expansion packet builders: `src/daqStreamHelpers.cpp`, `daqBuildThermocouplePacket()`, `daqBuildExpansionAnalogPacket()`, and `daqBuildExpansionDigitalPacket()`.
- File packet write sites: `src/main.cpp`, high-speed stream state and expansion stream services.
- Browser reader: `resourcefiles/webpageCharting.html`, `processHPDFile()`, `processHighSpeedPacket()`, and `processExpansionPacket()`.
