# Virtual Nose dataset

Recordings made with Virtual Nose nodes for [Atlas of Scent](https://www.atlasofscent.com),
with the notes taken while recording. Licence: **CC BY 4.0**
(see [../LICENSE-CC-BY-4.0.md](../LICENSE-CC-BY-4.0.md)).

**Status:** being recorded. The first recordings will be added after sensor
burn-in. A versioned, citable copy (with a DOI) will be published on Zenodo.

## Read this first

- These are **gas-sensor resistance readings**, not chemical measurements.
  They show how the air changed; they do not say which molecules were present
  or how much.
- Readings depend on the individual sensor, its age and the humidity.
  Compare recordings from the same node where you can, and always against a
  baseline (the recording's own clean-air minutes, or the node's clean-air
  reference listed in the manifest).
- Smell categories and notes are one person's description at the time.
- Locations of private places are deliberately coarse (for example "home,
  Miami"). Times are the node's local clock, without a time zone.

## Layout

```
data/
  manifest.csv          one row per recording
  recordings/
    <node>_<session>.csv   the recording, one row per heater step
```

## Recording files

One row per heater step, both sensors interleaved:

| Column | Meaning |
|---|---|
| `timestamp` | Node clock, `YYYY-MM-DDTHH:MM:SS`, local time |
| `uptime_ms` | Milliseconds since the node powered up |
| `node_id` | The node's name |
| `session` | Power-up counter on that node |
| `sensor` | `A` (0x76) or `B` (0x77) |
| `scan` | Scan number within the session, per sensor |
| `step` | Heater step, 0–9 |
| `heater_c` | Heater target temperature, °C |
| `gas_ohm` | Gas resistance, ohms (the reading that matters) |
| `temp_c`, `humidity_pct`, `pressure_hpa` | Conditions at the sensor |
| `heat_stable` | 1 if the heater reached its target for that step |

Heater profiles (firmware v0.1–v0.4):

| Sensor | Step temperatures (°C) |
|---|---|
| A | 320, 100, 100, 100, 200, 200, 200, 320, 320, 320 |
| B | 110, 140, 170, 200, 230, 260, 290, 320, 350, 380 |

## manifest.csv

| Column | Meaning |
|---|---|
| `file` | Path under `recordings/` |
| `title` | Short description |
| `mode` | `space` (a place) or `jar` (an object in a closed jar) |
| `is_reference` | `true` for clean-air reference recordings |
| `baseline_minutes` | Clean-air minutes at the start (jar recordings) |
| `category` | Smell category, lower case (e.g. `coffee`), blank if none |
| `scent_notes` | Free words for what it smelled like, separated by `;` |
| `intensity` | 1 (barely there) to 5 (overpowering), blank if not rated |
| `notes` | What was happening, where the node sat, fan on or off |
| `place` | Place name; coarse for private places |
| `city`, `country` | Where |
| `recorded_at` | Start time, node clock |
| `duration_s` | Length in seconds |
| `node_id` | Node name |
| `firmware` | Firmware version |
| `reference_file` | The clean-air reference this recording is compared against, if any |

## Cite

> Atlas of Scent — Virtual Nose dataset, https://github.com/joosisloose/atlas-of-scent-nose, CC BY 4.0.

A DOI will be added here once the dataset is on Zenodo.
