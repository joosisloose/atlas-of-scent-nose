import {
  SENSOR_IDS,
  type EnvSeries,
  type ParsedRecording,
  type ScanData,
  type SensorId,
  type SensorScans,
} from "./types";

// Parses the CSV a node writes to its SD card (firmware v0.1):
//
//   timestamp,uptime_ms,node_id,session,sensor,scan,step,heater_c,gas_ohm,
//   temp_c,humidity_pct,pressure_hpa,heat_stable
//
// One row is one heater step. Rows are grouped back into scans, and only
// complete scans are kept: the first scan after power-up is usually partial,
// and so is the last one if the plug was pulled.
//
// Pure and dependency-free, so it runs in a browser, in Node and under test.
// A day-long recording is ~13 MB of text; binScans() reduces it to compact
// scan data small enough to store or post.

const REQUIRED_COLUMNS = [
  "uptime_ms",
  "node_id",
  "sensor",
  "scan",
  "step",
  "heater_c",
  "gas_ohm",
] as const;

/** Stored recordings are capped at this many scans per sensor; longer ones
 *  are binned (median per step) so a day of data stays a few hundred KB. */
export const MAX_STORED_SCANS = 1500;

export type ParseResult =
  | { ok: true; recording: ParsedRecording }
  | { ok: false; error: ParseError };

export type ParseError = "empty" | "noHeader" | "missingColumns" | "noScans";

type PartialScan = {
  uptimeMs: number;
  timestamp: string;
  steps: Map<number, number>;
  heater: Map<number, number>;
  temp: number[];
  hum: number[];
  pres: number[];
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function parseRecordingCsv(text: string): ParseResult {
  const lines = text.split(/\r?\n/);
  let header: string[] | null = null;
  let col: Record<string, number> = {};

  let nodeId = "";
  let sessionNo: number | null = null;
  let rowCount = 0;
  let skippedRows = 0;

  // sensor -> scan number -> the steps seen so far, in file order.
  const scans = new Map<SensorId, Map<number, PartialScan>>();

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split(",");

    // The header can repeat (the serial log does when a node restarts).
    if (cells[0] === "timestamp" || cells.includes("gas_ohm")) {
      header = cells;
      col = Object.fromEntries(cells.map((name, index) => [name.trim(), index]));
      continue;
    }
    if (!header) continue;
    if (REQUIRED_COLUMNS.some((name) => col[name] === undefined)) {
      return { ok: false, error: "missingColumns" };
    }

    rowCount += 1;
    const sensor = cells[col.sensor] as SensorId;
    const scan = Number(cells[col.scan]);
    const step = Number(cells[col.step]);
    const ohms = Number(cells[col.gas_ohm]);
    const uptimeMs = Number(cells[col.uptime_ms]);

    // A torn last line (power cut mid-write) fails one of these and is dropped.
    if (
      cells.length < header.length ||
      !SENSOR_IDS.includes(sensor) ||
      !Number.isInteger(scan) ||
      !Number.isInteger(step) ||
      step < 0 ||
      step > 31 ||
      !Number.isFinite(ohms) ||
      ohms <= 0 ||
      !Number.isFinite(uptimeMs)
    ) {
      skippedRows += 1;
      continue;
    }

    if (!nodeId) nodeId = cells[col.node_id] ?? "";
    if (sessionNo === null && col.session !== undefined) {
      const parsedSession = Number(cells[col.session]);
      if (Number.isInteger(parsedSession)) sessionNo = parsedSession;
    }

    let bySensor = scans.get(sensor);
    if (!bySensor) {
      bySensor = new Map();
      scans.set(sensor, bySensor);
    }
    let entry = bySensor.get(scan);
    if (!entry) {
      entry = {
        uptimeMs,
        timestamp: "",
        steps: new Map(),
        heater: new Map(),
        temp: [],
        hum: [],
        pres: [],
      };
      bySensor.set(scan, entry);
    }
    entry.steps.set(step, ohms);
    entry.heater.set(step, Number(cells[col.heater_c]));
    entry.uptimeMs = uptimeMs;
    if (col.timestamp !== undefined && cells[col.timestamp]) {
      entry.timestamp = cells[col.timestamp];
    }
    const temp = Number(cells[col.temp_c]);
    const hum = Number(cells[col.humidity_pct]);
    const pres = Number(cells[col.pressure_hpa]);
    if (Number.isFinite(temp)) entry.temp.push(temp);
    if (Number.isFinite(hum)) entry.hum.push(hum);
    if (Number.isFinite(pres)) entry.pres.push(pres);
  }

  if (lines.every((line) => !line.trim())) return { ok: false, error: "empty" };
  if (!header) return { ok: false, error: "noHeader" };

  // Keep complete scans only. "Complete" means every step of that sensor's
  // profile, whose length is the most steps any of its scans reached.
  type Kept = { uptimeMs: number; timestamp: string; r: number[]; env: PartialScan };
  const kept = new Map<SensorId, Kept[]>();
  const heater: ScanData["heater"] = {};

  for (const sensor of SENSOR_IDS) {
    const bySensor = scans.get(sensor);
    if (!bySensor) continue;
    let profileLen = 0;
    for (const entry of bySensor.values()) {
      profileLen = Math.max(profileLen, entry.steps.size);
    }
    const complete: Kept[] = [];
    for (const entry of bySensor.values()) {
      if (entry.steps.size !== profileLen) continue;
      const r: number[] = [];
      for (let step = 0; step < profileLen; step += 1) {
        const value = entry.steps.get(step);
        if (value === undefined) break;
        r.push(value);
      }
      if (r.length !== profileLen) continue;
      if (!heater[sensor]) {
        heater[sensor] = Array.from(
          { length: profileLen },
          (_, step) => entry.heater.get(step) ?? 0,
        );
      }
      complete.push({ uptimeMs: entry.uptimeMs, timestamp: entry.timestamp, r, env: entry });
    }
    complete.sort((a, b) => a.uptimeMs - b.uptimeMs);
    if (complete.length > 0) kept.set(sensor, complete);
  }

  if (kept.size === 0) return { ok: false, error: "noScans" };

  let startMs = Infinity;
  let endMs = -Infinity;
  let recordedAt: string | null = null;
  for (const list of kept.values()) {
    if (list[0].uptimeMs < startMs) {
      startMs = list[0].uptimeMs;
      recordedAt = list[0].timestamp || null;
    }
    endMs = Math.max(endMs, list[list.length - 1].uptimeMs);
  }

  const sensors: ScanData["sensors"] = {};
  const scanCounts: ParsedRecording["scanCounts"] = {};
  let env: EnvSeries = { t: [], temp: [], hum: [], pres: [] };

  for (const sensor of SENSOR_IDS) {
    const list = kept.get(sensor);
    if (!list) continue;
    scanCounts[sensor] = list.length;

    const full: SensorScans = {
      t: list.map((scan) => (scan.uptimeMs - startMs) / 1000),
      r: list.map((scan) => scan.r),
    };
    sensors[sensor] = binScans(full, MAX_STORED_SCANS);

    // Conditions come from the first sensor present; both sit in the same air.
    if (env.t.length === 0) {
      const fullEnv: EnvSeries = {
        t: full.t,
        temp: list.map((scan) => (scan.env.temp.length ? mean(scan.env.temp) : NaN)),
        hum: list.map((scan) => (scan.env.hum.length ? mean(scan.env.hum) : NaN)),
        pres: list.map((scan) => (scan.env.pres.length ? mean(scan.env.pres) : NaN)),
      };
      env = binEnv(fullEnv, MAX_STORED_SCANS);
    }
  }

  return {
    ok: true,
    recording: {
      nodeId: nodeId || "unknown",
      sessionNo,
      recordedAt,
      durationSeconds: Math.round((endMs - startMs) / 1000),
      scanCounts,
      rowCount,
      skippedRows,
      data: { heater, sensors, env },
    },
  };
}

function binSize(length: number, maxScans: number): number {
  return length <= maxScans ? 1 : Math.ceil(length / maxScans);
}

/** Reduce a long series to at most `maxScans` scans: consecutive scans are
 *  grouped and each step takes the group's median, which keeps a brief spike
 *  from being averaged into its neighbours. Ohms are rounded — sub-ohm
 *  precision is noise at these magnitudes. */
export function binScans(scans: SensorScans, maxScans: number): SensorScans {
  const size = binSize(scans.t.length, maxScans);
  const out: SensorScans = { t: [], r: [] };
  for (let start = 0; start < scans.t.length; start += size) {
    const group = scans.r.slice(start, start + size);
    const steps = group[0].length;
    out.t.push(Math.round(mean(scans.t.slice(start, start + size))));
    out.r.push(
      Array.from({ length: steps }, (_, step) =>
        Math.round(median(group.map((scan) => scan[step]))),
      ),
    );
  }
  return out;
}

function binEnv(env: EnvSeries, maxScans: number): EnvSeries {
  const size = binSize(env.t.length, maxScans);
  const out: EnvSeries = { t: [], temp: [], hum: [], pres: [] };
  const round2 = (value: number) => Math.round(value * 100) / 100;
  const avg = (values: number[]) => {
    const finite = values.filter(Number.isFinite);
    return finite.length ? round2(mean(finite)) : 0;
  };
  for (let start = 0; start < env.t.length; start += size) {
    out.t.push(Math.round(mean(env.t.slice(start, start + size))));
    out.temp.push(avg(env.temp.slice(start, start + size)));
    out.hum.push(avg(env.hum.slice(start, start + size)));
    out.pres.push(avg(env.pres.slice(start, start + size)));
  }
  return out;
}
