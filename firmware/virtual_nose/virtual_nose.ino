/*
 * Virtual Nose — node firmware v0.4
 *
 * Hardware (all on one Qwiic / STEMMA QT cable chain):
 *   Adafruit ESP32-S3 Feather 8MB flash, no PSRAM (5323)
 *   2x Pimoroni BME690 breakout   sensor A = 0x76, sensor B = 0x77 (ADDR trace cut)
 *   Adafruit DS3231 clock          0x68
 * Recordings are stored in the Feather's own flash memory (about 16 hours).
 * The SparkFun Qwiic OpenLog is no longer used: on this board it held the
 * cable bus for seconds at a time and never saved the rows. Unplug it.
 *
 * What it does:
 *   Each sensor steps its heater through 10 temperatures (a "scan", about
 *   11 seconds) and measures gas resistance at every step. Every reading is
 *   stored and echoed over USB serial. A new file (S0000001.CSV, ...) starts
 *   at every power-up.
 *
 * Arduino IDE settings:
 *   Board: Adafruit Feather ESP32-S3 No PSRAM.  USB CDC On Boot: Enabled.
 *   partitions.csv in this folder gives the recordings ~6 MB of flash; the
 *   Partition Scheme menu is ignored while it is here.
 *
 * Libraries to install in the Arduino IDE (Tools > Manage Libraries):
 *   "RTClib" by Adafruit
 * The Bosch BME690 driver (bme69x.c / .h) is already in this sketch folder.
 *
 * Serial commands (115200 baud, end with Enter):
 *   T2026-11-10T08:42:00   set the clock
 *   Nnode02                set this node's name (remembered)
 *   S                      print status
 *   L                      list stored recordings
 *   D S0000003.CSV         print a recording as CSV (between BEGIN/END lines)
 *   X S0000003.CSV         delete a recording
 * tools/pull_recordings.py and the Atlas of Scent site use L / D / X. The first
 * of these within 3 minutes of power-up discards that power-up's own (empty)
 * recording and pauses recording, so importing doesn't leave junk files.
 */

#include <Wire.h>
#include <Preferences.h>
#include <RTClib.h>
#include <LittleFS.h>
#include "bme69x.h"

#define FIRMWARE_VERSION "0.4"

// ---------------------------------------------------------------- settings

// Heater profiles. Each sensor runs 10 steps; a step lasts
// (multiplier x ~140 ms). Both profiles add up to 77 units, so both
// sensors finish a scan in the same ~10.8 seconds.
//
// Profile A is Bosch's standard example profile (often called HP-354).
// Profile B is a slow ramp from cool to hot, so the two sensors see the
// same air in two different ways.
//
// Do not change these once you start building a library: fingerprints
// recorded with different profiles cannot be compared.
#define PROFILE_LEN 10
static uint16_t TEMP_A[PROFILE_LEN] = {320, 100, 100, 100, 200, 200, 200, 320, 320, 320};
static uint16_t MUL_A[PROFILE_LEN]  = {  5,   2,  10,  30,   5,   5,   5,   5,   5,   5};
static uint16_t TEMP_B[PROFILE_LEN] = {110, 140, 170, 200, 230, 260, 290, 320, 350, 380};
static uint16_t MUL_B[PROFILE_LEN]  = { 14,   7,   7,   7,   7,   7,   7,   7,   7,   7};

static const uint32_t SYNC_EVERY_MS = 30000;   // save the file this often
static const size_t KEEP_FREE_BYTES = 64 * 1024;  // stop recording below this
// Plugging the node into a computer to import starts a new recording too.
// If a computer asks for the file list this soon after power-up, that
// recording is just the import session: it is discarded and recording pauses.
static const uint32_t DISCARD_IF_YOUNGER_MS = 3UL * 60 * 1000;

// ------------------------------------------------------------------ state

struct Nose {
  char label;               // 'A' or 'B'
  uint8_t addr;             // I2C address
  uint16_t *temps;
  uint16_t *muls;
  struct bme69x_dev dev;
  struct bme69x_conf conf;
  struct bme69x_heatr_conf heatr;
  bool ok;
  uint32_t scan;            // counts completed scans
  int8_t lastStep;
};

static Nose noses[2] = {
  {'A', BME69X_I2C_ADDR_LOW,  TEMP_A, MUL_A},
  {'B', BME69X_I2C_ADDR_HIGH, TEMP_B, MUL_B},
};

// The first line of a stored recording, parsed. Blank start time = no clock.
// (Declared up here because the Arduino IDE adds function declarations above
// the first function, and parseStart() needs this type to exist by then.)
struct FileStart {
  String node;
  String session;
  bool hasTime = false;
  DateTime time;
  uint32_t uptime = 0;
};

static RTC_DS3231 rtc;
static Preferences prefs;

static bool rtcOk = false;
static bool fsMounted = false;     // flash storage available
static bool fsOk = false;          // this power-up's recording is open and storing
static bool importMode = false;    // a computer has asked for L / D / X
static uint32_t recordStartMs = 0;
static bool fsFull = false;
static String nodeId = "node01";
static uint32_t sessionNo = 0;
static char fileName[16];           // e.g. S0000001.CSV
static char filePath[20];           // e.g. /S0000001.CSV
static File logFile;
static uint32_t pollEveryMs = 140;
static uint32_t lastPoll = 0;
static uint32_t lastSync = 0;
static uint32_t rowsWritten = 0;
static String serialLine;

// ------------------------------------------------- Bosch driver callbacks

static BME69X_INTF_RET_TYPE i2cRead(uint8_t reg, uint8_t *data, uint32_t len, void *intf) {
  uint8_t addr = *(uint8_t *)intf;
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) return -1;
  if (Wire.requestFrom((int)addr, (int)len) != (int)len) return -1;
  for (uint32_t i = 0; i < len; i++) data[i] = Wire.read();
  return BME69X_INTF_RET_SUCCESS;
}

static BME69X_INTF_RET_TYPE i2cWrite(uint8_t reg, const uint8_t *data, uint32_t len, void *intf) {
  uint8_t addr = *(uint8_t *)intf;
  Wire.beginTransmission(addr);
  Wire.write(reg);
  Wire.write(data, len);
  return (Wire.endTransmission() == 0) ? BME69X_INTF_RET_SUCCESS : -1;
}

static void delayUs(uint32_t period, void *intf) {
  (void)intf;
  delayMicroseconds(period);
}

// ---------------------------------------------------------------- helpers

static bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

static void listDevices() {
  struct { uint8_t addr; const char *name; } expected[] = {
    {0x76, "BME690 sensor A"},
    {0x77, "BME690 sensor B"},
    {0x68, "DS3231 clock"},
  };
  Serial.println(F("Devices on the cable chain:"));
  for (auto &e : expected) {
    Serial.printf("  0x%02X  %-20s %s\n", e.addr, e.name,
                  i2cPresent(e.addr) ? "found" : "MISSING - reseat its cable");
  }
}

// ISO timestamp from the clock, or seconds since power-up if no clock.
static String timestamp() {
  if (!rtcOk) return "";
  DateTime t = rtc.now();
  char buf[20];
  snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02d",
           t.year(), t.month(), t.day(), t.hour(), t.minute(), t.second());
  return String(buf);
}

static bool startSensor(Nose &n) {
  n.dev.intf = BME69X_I2C_INTF;
  n.dev.intf_ptr = &n.addr;
  n.dev.read = i2cRead;
  n.dev.write = i2cWrite;
  n.dev.delay_us = delayUs;
  n.dev.amb_temp = 25;

  if (bme69x_init(&n.dev) != BME69X_OK) return false;

  n.conf.filter = BME69X_FILTER_OFF;
  n.conf.odr = BME69X_ODR_NONE;
  n.conf.os_hum = BME69X_OS_1X;
  n.conf.os_pres = BME69X_OS_1X;
  n.conf.os_temp = BME69X_OS_2X;
  if (bme69x_set_conf(&n.conf, &n.dev) != BME69X_OK) return false;

  uint32_t measUs = bme69x_get_meas_dur(BME69X_PARALLEL_MODE, &n.conf, &n.dev);
  n.heatr.enable = BME69X_ENABLE;
  n.heatr.heatr_temp_prof = n.temps;
  n.heatr.heatr_dur_prof = n.muls;
  n.heatr.shared_heatr_dur = (uint16_t)(140 - (measUs / 1000));
  n.heatr.profile_len = PROFILE_LEN;
  if (bme69x_set_heatr_conf(BME69X_PARALLEL_MODE, &n.heatr, &n.dev) != BME69X_OK) return false;
  if (bme69x_set_op_mode(BME69X_PARALLEL_MODE, &n.dev) != BME69X_OK) return false;

  pollEveryMs = (measUs / 1000) + n.heatr.shared_heatr_dur;
  n.scan = 0;
  n.lastStep = -1;
  return true;
}

// ------------------------------------------------------- storage (flash)
//
// Each recording is a file in the Feather's flash (LittleFS, which survives a
// pulled plug: at most the last 30 seconds are lost). To fit ~16 hours, rows
// are stored without the columns that never change within a file:
//
//   #nose,1,<node>,<session>,<start time or blank>,<start uptime_ms>
//   <uptime_ms>,<sensor>,<scan>,<step>,<heater_c>,<gas_ohm>,<temp_c>,<humidity_pct>,<pressure_hpa>,<heat_stable>
//
// The D command rebuilds the full CSV (with timestamp, node and session) that
// the analysis code expects.

static const char *CSV_HEADER =
    "timestamp,uptime_ms,node_id,session,sensor,scan,step,heater_c,"
    "gas_ohm,temp_c,humidity_pct,pressure_hpa,heat_stable";

static size_t freeBytes() {
  size_t total = LittleFS.totalBytes(), used = LittleFS.usedBytes();
  return used >= total ? 0 : total - used;
}

static bool fsOpenSession() {
  if (!LittleFS.begin(false)) {
    Serial.println(F("Preparing the flash memory for recordings (first run only, ~30 s)..."));
    if (!LittleFS.begin(true)) return false;  // formats, then mounts
  }
  fsMounted = true;
  recordStartMs = millis();
  snprintf(fileName, sizeof(fileName), "S%07lu.CSV", (unsigned long)(sessionNo % 10000000UL));
  snprintf(filePath, sizeof(filePath), "/%s", fileName);
  logFile = LittleFS.open(filePath, FILE_APPEND);
  if (!logFile) return false;
  logFile.printf("#nose,1,%s,%lu,%s,%lu\n", nodeId.c_str(), (unsigned long)sessionNo,
                 timestamp().c_str(), (unsigned long)millis());
  logFile.flush();
  return true;
}

static void writeRow(const String &full, const String &stored) {
  Serial.println(full);
  if (!fsOk || fsFull) return;
  if (freeBytes() < KEEP_FREE_BYTES) {
    fsFull = true;
    logFile.flush();
    Serial.println(F("# STORAGE FULL: recording stopped. Import and delete old recordings."));
    return;
  }
  logFile.println(stored);
  rowsWritten++;
}

static bool parseStart(const String &line, FileStart &out) {
  // #nose,1,<node>,<session>,<time>,<uptime>
  if (!line.startsWith("#nose,1,")) return false;
  String rest = line.substring(8);
  String parts[4];
  for (int i = 0; i < 4; i++) {
    int comma = rest.indexOf(',');
    if (comma < 0 && i < 3) return false;
    parts[i] = comma < 0 ? rest : rest.substring(0, comma);
    rest = comma < 0 ? "" : rest.substring(comma + 1);
  }
  out.node = parts[0];
  out.session = parts[1];
  parts[2].trim();
  out.hasTime = parts[2].length() == 19;
  if (out.hasTime) out.time = DateTime(parts[2].c_str());
  out.uptime = (uint32_t)parts[3].toInt();
  return true;
}

static void listFiles() {
  File root = LittleFS.open("/");
  Serial.println(F("BEGIN LIST"));
  for (File f = root.openNextFile(); f; f = root.openNextFile()) {
    String name = f.name();
    if (name.startsWith("/")) name = name.substring(1);
    String first = f.readStringUntil('\n');
    FileStart start;
    bool ok = parseStart(first, start);
    char when[20] = "";
    if (ok && start.hasTime) {
      snprintf(when, sizeof(when), "%04d-%02d-%02dT%02d:%02d:%02d", start.time.year(),
               start.time.month(), start.time.day(), start.time.hour(), start.time.minute(),
               start.time.second());
    }
    Serial.printf("FILE,%s,%lu,%s,%s\n", name.c_str(), (unsigned long)f.size(), when,
                  (fsOk && name == fileName) ? "current" : "");
    f.close();
  }
  Serial.printf("SPACE,%lu,%lu\n", (unsigned long)LittleFS.usedBytes(),
                (unsigned long)LittleFS.totalBytes());
  Serial.println(F("END LIST"));
}

static String cleanName(String name) {
  name.trim();
  if (name.startsWith("/")) name = name.substring(1);
  // Recording names only: S + 7 digits + .CSV. Nothing else can be read or deleted.
  if (name.length() != 12 || name.charAt(0) != 'S' || !name.endsWith(".CSV")) return "";
  for (int i = 1; i < 8; i++) if (!isDigit(name.charAt(i))) return "";
  return name;
}

static void dumpFile(String name) {
  name = cleanName(name);
  if (name.length() == 0) { Serial.println(F("ERROR bad file name")); return; }
  if (name == fileName && fsOk) logFile.flush();
  File f = LittleFS.open("/" + name, FILE_READ);
  if (!f) { Serial.println(F("ERROR no such file")); return; }

  FileStart start;
  if (!parseStart(f.readStringUntil('\n'), start)) {
    f.close();
    Serial.println(F("ERROR not a recording"));
    return;
  }
  Serial.printf("BEGIN %s\n", name.c_str());
  Serial.println(CSV_HEADER);
  char stamp[20] = "";
  while (f.available()) {
    String line = f.readStringUntil('\n');
    line.trim();
    int comma = line.indexOf(',');
    if (comma <= 0) continue;  // blank or torn last line
    uint32_t uptime = (uint32_t)line.substring(0, comma).toInt();
    if (start.hasTime) {
      DateTime t = start.time + TimeSpan((int32_t)((uptime - start.uptime) / 1000));
      snprintf(stamp, sizeof(stamp), "%04d-%02d-%02dT%02d:%02d:%02d", t.year(), t.month(),
               t.day(), t.hour(), t.minute(), t.second());
    }
    Serial.printf("%s,%lu,%s,%s,%s\n", stamp, (unsigned long)uptime, start.node.c_str(),
                  start.session.c_str(), line.c_str() + comma + 1);
  }
  f.close();
  Serial.printf("END %s\n", name.c_str());
}

static void deleteFile(String name) {
  name = cleanName(name);
  if (name.length() == 0) { Serial.println(F("ERROR bad file name")); return; }
  if (fsOk && name == fileName) {
    Serial.println(F("ERROR that recording is still running"));
    return;
  }
  if (LittleFS.remove("/" + name)) {
    Serial.printf("DELETED %s\n", name.c_str());
    if (fsFull && freeBytes() >= KEEP_FREE_BYTES * 2) fsFull = false;  // room again
  } else {
    Serial.println(F("ERROR no such file"));
  }
}

static void pollSensor(Nose &n) {
  struct bme69x_data data[3];
  uint8_t nFields = 0;
  int8_t rslt = bme69x_get_data(BME69X_PARALLEL_MODE, data, &nFields, &n.dev);
  if (rslt < 0) return;  // bus error; try again next poll

  for (uint8_t i = 0; i < nFields; i++) {
    struct bme69x_data &d = data[i];
    // Keep only fresh readings where the gas measurement actually ran.
    if (!(d.status & BME69X_NEW_DATA_MSK) || !(d.status & BME69X_GASM_VALID_MSK)) continue;

    int8_t step = (int8_t)d.gas_index;
    if (step <= n.lastStep) n.scan++;  // wrapped round: a new scan has begun
    n.lastStep = step;

    String uptime = String(millis());
    String rest;
    rest.reserve(80);
    rest += n.label;                     rest += ',';
    rest += String(n.scan);              rest += ',';
    rest += String(step);                rest += ',';
    rest += String(n.temps[step % PROFILE_LEN]); rest += ',';
    rest += String(d.gas_resistance, 0); rest += ',';
    rest += String(d.temperature, 2);    rest += ',';
    rest += String(d.humidity, 2);       rest += ',';
    rest += String(d.pressure / 100.0f, 2); rest += ',';
    rest += (d.status & BME69X_HEAT_STAB_MSK) ? '1' : '0';

    String full = timestamp() + ',' + uptime + ',' + nodeId + ',' + String(sessionNo) + ',' + rest;
    writeRow(full, uptime + ',' + rest);

    if (step == PROFILE_LEN - 1) digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
  }
}

static void printStatus() {
  Serial.println();
  Serial.printf("Virtual Nose firmware %s   node: %s   session: %lu\n",
                FIRMWARE_VERSION, nodeId.c_str(), (unsigned long)sessionNo);
  listDevices();
  Serial.printf("Clock: %s\n", rtcOk ? timestamp().c_str() : "not available");
  if (fsOk) {
    Serial.printf("Recording to: %s   rows stored: %lu   space left: %lu KB of %lu KB%s\n",
                  fileName, (unsigned long)rowsWritten, (unsigned long)(freeBytes() / 1024),
                  (unsigned long)(LittleFS.totalBytes() / 1024), fsFull ? "   FULL" : "");
  } else if (fsMounted) {
    Serial.printf("Recording: paused (connected for import)   space left: %lu KB of %lu KB\n",
                  (unsigned long)(freeBytes() / 1024),
                  (unsigned long)(LittleFS.totalBytes() / 1024));
  } else {
    Serial.println(F("Recording to: nowhere (flash storage failed) - serial only"));
  }
  Serial.println();
}

// The first L / D / X means a computer is importing. See DISCARD_IF_YOUNGER_MS.
static void enterImportMode() {
  if (importMode) return;
  importMode = true;
  if (!fsOk) return;
  if (millis() - recordStartMs < DISCARD_IF_YOUNGER_MS) {
    logFile.close();
    LittleFS.remove(filePath);
    fsOk = false;
    Serial.printf("# Connected for import: %s (started at this power-up) was discarded; "
                  "recording paused until the next power-up.\n", fileName);
  } else {
    Serial.printf("# Connected for import: %s keeps recording.\n", fileName);
  }
}

static void handleCommand(String line) {
  line.trim();
  if (line.length() == 0) return;
  char c = line.charAt(0);
  String arg = line.substring(1);
  arg.trim();

  if (c == 'T' || c == 't') {
    int y, mo, d, h, mi, s;
    if (rtcOk && sscanf(arg.c_str(), "%d-%d-%dT%d:%d:%d", &y, &mo, &d, &h, &mi, &s) == 6) {
      rtc.adjust(DateTime(y, mo, d, h, mi, s));
      Serial.printf("Clock set to %s\n", timestamp().c_str());
    } else {
      Serial.println(F("Use: T2026-11-10T08:42:00  (needs the clock connected)"));
    }
  } else if (c == 'N' || c == 'n') {
    if (arg.length() >= 1 && arg.length() <= 12 && arg.indexOf(',') < 0) {
      nodeId = arg;
      prefs.putString("node", nodeId);
      Serial.printf("Node name is now %s\n", nodeId.c_str());
    } else {
      Serial.println(F("Use: Nnode02  (1-12 characters, no commas)"));
    }
  } else if (c == 'S' || c == 's') {
    printStatus();
  } else if ((c == 'L' || c == 'l') && fsMounted) {
    enterImportMode();
    listFiles();
  } else if ((c == 'D' || c == 'd') && fsMounted) {
    enterImportMode();
    dumpFile(arg);
  } else if ((c == 'X' || c == 'x') && fsMounted) {
    enterImportMode();
    deleteFile(arg);
  } else {
    Serial.println(F("Commands: T<time>  N<name>  S  L  D<file>  X<file>"));
  }
}

// Blink forever: nothing can be recorded without at least one sensor.
static void haltNoSensors() {
  Serial.println(F("No BME690 sensor responded. Check the cables and the hub."));
  while (true) {
    digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
    delay(150);
  }
}

// ------------------------------------------------------------------ setup

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  delay(1500);  // give USB serial a moment so the first lines are visible

  // The Feather can switch power to its STEMMA QT port; make sure it is on.
#if defined(PIN_I2C_POWER)
  pinMode(PIN_I2C_POWER, OUTPUT);
  digitalWrite(PIN_I2C_POWER, HIGH);
  delay(50);
#endif

  Wire.begin();
  Wire.setClock(100000);  // slow and steady: long cable plus a hub
  Wire.setTimeOut(50);

  prefs.begin("nose", false);
  nodeId = prefs.getString("node", "node01");
  sessionNo = prefs.getULong("session", 0) + 1;
  prefs.putULong("session", sessionNo);

  // Clock
  rtcOk = i2cPresent(0x68) && rtc.begin();
  if (rtcOk && rtc.lostPower()) {
    // First run or dead coin cell: use the time this firmware was compiled.
    rtc.adjust(DateTime(F(__DATE__), F(__TIME__)));
    Serial.println(F("Clock was not set; set to firmware build time. Use T to correct it."));
  }

  // Storage
  fsOk = fsOpenSession();
  if (!fsOk) {
    Serial.println(F("Flash storage failed to start. Logging to USB serial only."));
  }

  // Sensors
  for (Nose &n : noses) {
    n.ok = i2cPresent(n.addr) && startSensor(n);
  }

  printStatus();
  if (!noses[0].ok && !noses[1].ok) haltNoSensors();

  Serial.println(CSV_HEADER);
  lastSync = millis();
}

// ------------------------------------------------------------------- loop

void loop() {
  uint32_t now = millis();

  if (now - lastPoll >= pollEveryMs) {
    lastPoll = now;
    for (Nose &n : noses) {
      if (n.ok) pollSensor(n);
    }
  }

  if (fsOk && now - lastSync >= SYNC_EVERY_MS) {
    lastSync = now;
    logFile.flush();  // so a pulled plug loses at most 30 seconds
  }

  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') {
      handleCommand(serialLine);
      serialLine = "";
    } else if (serialLine.length() < 60) {
      serialLine += ch;
    }
  }
}
