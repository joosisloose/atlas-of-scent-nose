# Atlas of Scent — Virtual Nose

An open, low-cost "virtual nose": a pocket-sized node with two Bosch BME690
gas sensors that records how a place or an object changes the air, plus the
code to analyse those recordings and an open dataset of them.

It is the capture tool behind [Atlas of Scent](https://www.atlasofscent.com),
a map of how places smell. Everything here is published so anyone can build a
node, record with it, and compare their recordings with ours.

> **What it measures, and what it doesn't.** The sensors measure how the
> electrical resistance of a heated metal-oxide film changes when gases reach
> it, at ten heater temperatures. That gives each smell a *fingerprint* you can
> compare with other recordings. It does **not** identify molecules or measure
> concentrations: that needs lab equipment such as GC-MS. Treat matches as
> "this resembles that", not as chemistry.

## What's here

| Folder | Contents | Licence |
|---|---|---|
| [`firmware/`](firmware/virtual_nose) | Arduino sketch for the node (ESP32-S3), with Bosch's BME69x driver | MIT; the Bosch driver is BSD-3-Clause |
| [`hardware/`](hardware/BUILD.md) | Parts list, assembly, housing and recording guide | CC BY 4.0 |
| [`analysis/`](analysis) | TypeScript library: parse recordings, compute fingerprints, compare and match, detect changes | MIT |
| [`tools/`](tools) | `pull_recordings.py` (copy recordings off a node over USB) and `make_samples.py` (synthetic test data) | MIT |
| [`data/`](data) | The Virtual Nose dataset: recordings plus their notes | CC BY 4.0 |

## Quick start

1. **Build a node** (about an hour, no soldering): [hardware/BUILD.md](hardware/BUILD.md).
2. **Flash the firmware** with Arduino IDE: same guide, "Flash the firmware".
3. **Record.** Power it from a USB power bank; every power-up starts a new
   recording in the node's own memory (about 20 hours of space).
4. **Copy recordings off** over USB:
   ```bash
   pip install pyserial
   python tools/pull_recordings.py --out my-recordings/
   ```
5. **Analyse** with the library in [`analysis/`](analysis):
   ```ts
   import { parseRecordingCsv, computeFingerprint, responseOf, similarity } from "./analysis/src";

   const parsed = parseRecordingCsv(csvText);
   if (parsed.ok) {
     const fp = computeFingerprint(parsed.recording.data, { mode: "jar", baselineSeconds: 300 });
     const response = responseOf(fp); // change from the clean-air minutes, per heater step
   }
   ```

## Taking a snapshot

The nose measures *change*, so every recording needs a clean-air baseline from
the same node. Start the node at least 5 minutes before the part you care
about; the analysis ignores the first 2 minutes.

**A place** (a room, a shop, a street corner, a garage)

1. Record a clean-air reference first: 15–20 minutes outdoors or in a neutral
   room, with the same node.
2. At the place, switch the node on and let it warm up for 5 minutes.
3. Set it at about head height, away from doors and vents, with the fan running.
4. Record for at least 10 minutes. Note what you smell, and the time of
   anything that changes: a door opening, an oven, a car starting.

**An object** (coffee beans, an apple, an old bottle of fragrance)

1. Unplug the fan and seal the sensor box, vents down, over a ~50 mm hole in
   the lid of a clean, empty jar.
2. Record 5 minutes of the empty jar: that's the baseline.
3. Put the object in, close the jar, and record for 10 more minutes.
4. Air the jar out before the next sample, so one smell doesn't linger into
   the next.

Then copy the recording off over USB (Quick start, step 4) and keep your notes
with it. [hardware/BUILD.md](hardware/BUILD.md#recording) has the details on
storage and copying.

## How the analysis works

- Each sensor steps its heater through 10 temperatures every ~11 seconds (a
  *scan*). Sensor A runs Bosch's standard profile (320 → 100 → 200 → 320 °C);
  sensor B runs a 110 → 380 °C staircase.
- Readings are worked in log10(ohms). The first 2 minutes after power-up are
  warm-up and are ignored.
- A **response** is the median of the sample minus the median of a clean-air
  baseline at each heater step: either the recording's own first minutes (jar
  recordings) or a separate clean-air reference recorded with the same node
  (recordings of a space).
- Two responses are compared by the **shape** of each sensor's response across
  heater steps (mean-centred cosine, 0–100). Almost every smell lowers
  resistance everywhere, so comparing raw responses makes unrelated smells
  look 85–90% alike; comparing shapes does not.
- **Change detection** flags stretches where readings move more than 6 robust
  standard deviations from the recording's own recent normal, for at least
  three scans.
- Only recordings made with the same heater profiles are compared, and
  comparisons are most reliable between recordings from the same node.

## Status

- Firmware v0.4 runs on the hardware (tested 2026-11-27): both sensors, the
  clock and the flash storage work, and recordings copy off complete.
- The dataset is being recorded; the first recordings will appear in
  [`data/`](data) after sensor burn-in.
- Contributions of recordings from other nodes are welcome once the format
  settles; open an issue first.

## Licences

- **Code** (firmware, analysis library, tools): [MIT](LICENSE).
- **Documentation and data** (`hardware/`, `data/`, this README):
  [CC BY 4.0](LICENSE-CC-BY-4.0.md). Credit "Atlas of Scent — Virtual Nose" with
  a link to this repository.
- **Third-party parts** keep their own licences: see [NOTICE.md](NOTICE.md).

## How to cite

Each GitHub release is archived on [Zenodo](https://zenodo.org) with a
permanent DOI. Cite the release you used:

> Joos, S. (2026). *Atlas of Scent Digital Nose: open hardware, firmware,
> analysis code and dataset* (Version 0.4.0) [Data set]. Zenodo.
> https://doi.org/10.5281/zenodo.XXXXXXX

GitHub's "Cite this repository" button gives the same citation in APA and
BibTeX, from [`CITATION.cff`](CITATION.cff).

## Credits

Built on Bosch Sensortec's BME69x Sensor API (BSD-3-Clause) and Adafruit's
RTClib. Background reading that shaped the method:
[teach-your-pi-to-sniff-with-bme688](https://github.com/mcalisterkm/teach-your-pi-to-sniff-with-bme688),
[Bosch's DIY BME688 eNose guide](https://community.bosch-sensortec.com/t5/MEMS-sensors-forum/The-Guide-to-Building-your-own-BME688-based-eNose-Application/m-p/83505),
and [SmellNet](https://github.com/lunring/SmellNet).
