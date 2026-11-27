// Shared types for the Virtual Nose pipeline.
//
// A node carries one or two BME690 gas sensors. Each sensor steps its heater
// through a fixed profile (a "scan", ~11 s) and reports one gas resistance per
// step. Everything downstream is built from those per-step resistances.

export type SensorId = "A" | "B";

export const SENSOR_IDS: readonly SensorId[] = ["A", "B"];

export type RecordingMode = "space" | "jar";

/** One sensor's scans: `t[i]` is seconds from the start of the recording and
 *  `r[i]` holds that scan's gas resistance in ohms, one value per heater step. */
export type SensorScans = {
  t: number[];
  r: number[][];
};

/** Ambient conditions, one reading per scan of the first sensor present. */
export type EnvSeries = {
  t: number[];
  temp: number[];
  hum: number[];
  pres: number[];
};

/** The compact form of a recording that is stored and re-analysed. */
export type ScanData = {
  /** Heater temperature (°C) per step, per sensor. */
  heater: Partial<Record<SensorId, number[]>>;
  sensors: Partial<Record<SensorId, SensorScans>>;
  env: EnvSeries;
};

export type ParsedRecording = {
  nodeId: string;
  sessionNo: number | null;
  /** Node clock at the first kept scan, as written (no time zone), or null. */
  recordedAt: string | null;
  durationSeconds: number;
  /** Complete scans kept, per sensor, before any binning. */
  scanCounts: Partial<Record<SensorId, number>>;
  rowCount: number;
  skippedRows: number;
  data: ScanData;
};

export type SensorFingerprint = {
  /** Median log10(ohms) per heater step across the sample window. */
  sample: number[];
  /** The same over the baseline window, when the recording has one. */
  baseline: number[] | null;
  /** Scan-to-scan spread (MAD of log10 ohms) per step in the sample window. */
  spread: number[];
  scans: number;
};

export type Fingerprint = {
  version: 1;
  /** Identifies the heater profiles. Fingerprints only compare within one. */
  profileKey: string;
  sensors: Partial<Record<SensorId, SensorFingerprint>>;
  env: { tempC: number | null; humidityPct: number | null; pressureHpa: number | null };
};

export type ChangeEvent = {
  startS: number;
  endS: number;
  /** Largest departure from the rolling baseline, in robust standard deviations. */
  peakZ: number;
  /** "drop": resistance fell, i.e. more reactive vapour arrived. */
  direction: "drop" | "rise";
};

export type TimelinePoint = { t: number; pct: number };

export type Timeline = Partial<Record<SensorId, TimelinePoint[]>>;
