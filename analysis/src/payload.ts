import { MAX_STORED_SCANS } from "./parse";
import {
  SENSOR_IDS,
  type RecordingMode,
  type ScanData,
  type SensorId,
} from "./types";

// Checks for compact scan data arriving from somewhere untrusted (for
// example a browser that parsed the CSV and posted the result as JSON):
// the shape is re-checked before anything is stored or analysed.

export const MAX_HEATER_STEPS = 16;
export const MAX_BASELINE_MINUTES = 240;
export const MODES: readonly RecordingMode[] = ["space", "jar"];

/** Default baseline window per mode, in minutes. Jar recordings open with an
 *  empty jar; a space recording has no clean-air stretch to offer. */
export const DEFAULT_BASELINE_MINUTES: Record<RecordingMode, number> = {
  jar: 5,
  space: 0,
};

function isNumberArray(value: unknown, length?: number): value is number[] {
  return (
    Array.isArray(value) &&
    (length === undefined || value.length === length) &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

/** Returns the scan data if it is well-formed, otherwise null. */
export function parseScanData(json: string): ScanData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const heaterIn = input.heater as Record<string, unknown> | undefined;
  const sensorsIn = input.sensors as Record<string, unknown> | undefined;
  const envIn = input.env as Record<string, unknown> | undefined;
  if (!heaterIn || !sensorsIn || !envIn) return null;

  const heater: ScanData["heater"] = {};
  const sensors: ScanData["sensors"] = {};

  for (const id of SENSOR_IDS as readonly SensorId[]) {
    const scans = sensorsIn[id] as Record<string, unknown> | undefined;
    if (scans === undefined) continue;
    const profile = heaterIn[id];
    if (!isNumberArray(profile) || profile.length < 1 || profile.length > MAX_HEATER_STEPS) {
      return null;
    }
    if (!scans || !isNumberArray(scans.t) || !Array.isArray(scans.r)) return null;
    if (scans.t.length === 0 || scans.t.length > MAX_STORED_SCANS) return null;
    if (scans.r.length !== scans.t.length) return null;
    for (const row of scans.r) {
      if (!isNumberArray(row, profile.length) || row.some((ohms) => ohms <= 0)) return null;
    }
    heater[id] = profile;
    sensors[id] = { t: scans.t, r: scans.r as number[][] };
  }
  if (Object.keys(sensors).length === 0) return null;

  if (
    !isNumberArray(envIn.t) ||
    envIn.t.length > MAX_STORED_SCANS ||
    !isNumberArray(envIn.temp, envIn.t.length) ||
    !isNumberArray(envIn.hum, envIn.t.length) ||
    !isNumberArray(envIn.pres, envIn.t.length)
  ) {
    return null;
  }

  return {
    heater,
    sensors,
    env: { t: envIn.t, temp: envIn.temp, hum: envIn.hum, pres: envIn.pres },
  };
}

/** The node writes its clock as `2026-11-10T08:42:00` with no zone. Accept
 *  exactly that (it is stored as a zoneless timestamp), reject anything else. */
export function parseNodeTimestamp(value: string | null): string | null {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value) ? value : null;
}

/** Lower-case, single-spaced label, so "Coffee " and "coffee" are one category. */
export function normalizeLabel(value: string | null | undefined): string | null {
  const cleaned = (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return cleaned ? cleaned.slice(0, 60) : null;
}
