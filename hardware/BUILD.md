# Build a Virtual Nose

About an hour of assembly, no soldering, plus 48 hours of sensor burn-in.
Every connection is a plug-in STEMMA QT / Qwiic cable.

## Parts

| Part | Qty | Role |
|---|---|---|
| Adafruit ESP32-S3 Feather, 8 MB flash, no PSRAM (product 5323) | 1 | Controller and storage |
| Pimoroni BME690 breakout | 2 | Gas sensors A and B |
| Adafruit DS3231 precision RTC, STEMMA QT (product 5188) | 1 | Clock |
| CR1220 coin cell | 1 | Keeps the clock running while unplugged |
| Adafruit STEMMA QT 5-port hub (product 5625) | 1 | Joins the sensors |
| STEMMA QT / Qwiic cables: short (50–100 mm) | 3 | Hub to sensors, Feather to clock |
| STEMMA QT / Qwiic cable: 200 mm | 1 | Sensor box to electronics box |
| Adafruit 5 V USB fan, 30 mm (product 6105) | 1 | Draws air across the sensors |
| Hammond 1551V3GY vented box, 60 × 60 × 20 mm | 1 | Sensor box |
| Hammond 1551V4GY vented box, 80 × 80 × 20 mm | 1 | Electronics box |
| USB-C cable and a USB power bank with two ports | 1 each | Power; the cable also connects to a computer |
| Foam tape, a few zip ties, a little putty | — | Mounting and sealing |

| Address | Device |
|---|---|
| 0x76 | BME690 sensor A |
| 0x77 | BME690 sensor B (after the address cut below) |
| 0x68 | DS3231 clock |

## Layout

Two boxes keep the board's warmth away from the sensors:

```
 Sensor box (60 mm)                         Electronics box (80 mm)
 ┌──────────────────────────┐               ┌──────────────────────────┐
 │ vents → [A]              │               │          [Feather]──USB-C──► power bank
 │                 [hub]────┼── 200 mm ─────┼──►[clock]─┘               │
 │ vents → [B]       (fan on│lid, far end)  │                          │
 └──────────────────────────┘               └──────────────────────────┘
 air in at the sensor end → across A and B → out through the fan
```

Cable chain: Feather → clock → 200 mm cable → hub → sensors A and B.

## Assembly

1. **Set the second sensor's address.** Both BME690 boards arrive at 0x76. On
   the back of one, find the thin trace labelled **ADDR** between two pads and
   score through it with a craft knife (3–4 firm strokes) until the copper line
   is visibly broken. Mark that board **B**; it is now 0x77.
2. **Open both boxes** (press the side clips) and push out the round knockout
   in each base with a flat screwdriver.
3. **Sensor box.** The fan goes on the end of the lid farthest from the cable
   hole; the sensors go at the opposite end, under the lid vents. Stick A and
   B to the base with foam tape, chips facing the vents, and the hub nearby.
   Plug a short cable from the hub to each sensor. Plug the 200 mm cable into
   a free hub port and pass it out through the knockout; seal the gap around
   it with putty, so the fan draws air through the vents and across the
   sensors rather than through the hole.
4. **Electronics box.** Press the CR1220 into the clock, **+ side up**. Stick
   the Feather and the clock to the base, the Feather's USB-C port facing the
   knockout. Plug a short cable from the Feather to the clock, and the 200 mm
   cable from the sensor box into the clock's second port. Pass the USB-C
   cable in and plug it into the Feather.
5. **Fan.** Sit it flat on the **outside** of the sensor box lid, at the end
   away from the sensors, with its airflow arrow pointing away from the lid
   so it pulls air out. Zip-tie it through the lid vents and its corner holes.
6. **Close up.** Snap both boxes shut and keep them at least 15 cm apart.
   Plug the Feather and the fan into the power bank.
7. **Burn in.** Run it for 48 hours somewhere ventilated. New sensors drift
   for their first days, and new tape and plastic give off fumes the sensors
   would otherwise record. Delete the burn-in recordings afterwards.

New housings, tape, putty and prints all give off VOCs. Use the same
materials in every node so they don't add a hidden difference between nodes.

## Flash the firmware

1. Install the [Arduino IDE](https://www.arduino.cc/en/software).
2. **Settings → Additional boards manager URLs**, add
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`.
3. **Tools → Board → Boards Manager**: install **esp32 by Espressif Systems**.
4. **Tools → Manage Libraries**: install **RTClib** by Adafruit.
5. Open `firmware/virtual_nose/virtual_nose.ino`. The Bosch driver and
   `partitions.csv` (which gives recordings ~6 MB of the flash) sit in the
   same folder and are picked up automatically.
6. Plug in the Feather. **Tools → Board → ESP32 Arduino → Adafruit Feather
   ESP32-S3 No PSRAM**, **Tools → Port →** the `usbmodem` / `ttyACM` / `COM`
   port, and **Tools → USB CDC On Boot → Enabled**.
7. Click **Upload**. If it can't connect: hold **BOOT**, tap **RESET**,
   release **BOOT**, and upload again.

If the sketch changes on disk (for example after `git pull`), quit and reopen
Arduino IDE before uploading: an open IDE saves its old copy over the new one.

## First run

Open **Tools → Serial Monitor** at 115200 baud and press **RESET**. The node
lists the devices it found (expect 0x76, 0x77 and 0x68) and the space left.
Then type, each followed by Enter:

| Command | What it does |
|---|---|
| `T2026-11-27T14:30:00` | Set the clock to the current local time (capital T between date and time, no spaces). |
| `Nnose-01` | Name the node; the name goes into every recording. |
| `S` | Status: clock, name, session, devices, space left. |
| `L` | List stored recordings. |
| `D S0000003.CSV` | Print a recording as CSV between `BEGIN` and `END` lines. |
| `X S0000003.CSV` | Delete a recording (not the one running now). |

Check the clock holds: unplug for 10 seconds, plug back in, press RESET.
"Clock was not set" must not appear. If it does, the coin cell is missing,
flat or upside down.

Breath test: after 2 minutes, breathe gently on one sensor. Its `gas_ohm`
values should drop sharply and recover within a minute or two.

## Recording

Every power-up starts a new recording (`S0000001.CSV`, …): a full scan from
each sensor about every 11 seconds, saved every 30 seconds. About 20 hours fit;
when storage is nearly full the node stops recording and says so.

- **Warm-up:** start the node at least 5 minutes before the part you care
  about. The analysis ignores the first 2 minutes.
- **A space** (a room, a shop, a street): first record a **clean-air
  reference** with the same node, 15–20 minutes outdoors or in a neutral room.
  Space recordings are compared against it.
- **An object (jar):** unplug the fan. Seal the sensor box, vents down, over a
  ~50 mm hole in a spare jar lid. Run 5 minutes with the jar empty, then add
  the sample for 10 minutes. Those first 5 minutes are the baseline.
- **Notes:** write down what you smell, what's happening, where the node sits,
  and the time of anything that changes (a door opening, a car starting).

Copying recordings off: `python tools/pull_recordings.py --out my-recordings/`.
Plugging in to copy starts a new recording like any power-up; if the computer
asks for the list within 3 minutes, the node discards that recording and
pauses, so copying doesn't leave empty files behind.

## Why not an SD card?

The first build used a SparkFun Qwiic OpenLog (I²C microSD logger). On the
ESP32-S3 it held the cable bus for seconds at a time and every file stayed at
0 bytes (tested with firmware v0.1–v0.2). The Feather's own flash replaced it.
A card reader wired to the Feather's SPI pins (for example Adafruit's
Adalogger FeatherWing) would work, but needs soldering.
