import {
  SENSOR_IDS,
  type ChangeEvent,
  type Fingerprint,
  type RecordingMode,
  type ScanData,
  type SensorFingerprint,
  type SensorId,
  type Timeline,
} from "./types";

// Stages 2 and 3 of the pipeline: turn scans into a fingerprint, and compare
// fingerprints.
//
// A gas sensor's resistance spans decades and responds to vapour by a ratio,
// not a difference, so everything here works in log10(ohms). The shape of
// log-resistance across the heater steps is dominated by the heater itself —
// two rooms that smell nothing alike still correlate at ~0.99 — so a raw
// fingerprint is never compared directly. What gets compared is the
// *response*: the sample minus a clean-air baseline, step by step. The
// baseline is either the opening minutes of the same recording (the jar
// routine: empty jar first, then the sample) or a separate reference
// recording from the same node.

/** After the baseline window, skip this long while the jar's headspace fills. */
export const SETTLE_SECONDS = 120;

/** Below this RMS response (log10 units, ~2.3% in resistance) the sample is
 *  indistinguishable from the baseline and a match would be noise. */
export const FAINT_RESPONSE = 0.01;

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mad(values: number[], center: number): number {
  return median(values.map((value) => Math.abs(value - center)));
}

const round4 = (value: number) => Math.round(value * 10000) / 10000;

export function profileKey(heater: ScanData["heater"]): string {
  return SENSOR_IDS.filter((id) => heater[id])
    .map((id) => `${id}:${heater[id]!.join("-")}`)
    .join("|");
}

function stepMedians(rows: number[][]): { center: number[]; spread: number[] } {
  const steps = rows[0]?.length ?? 0;
  const center: number[] = [];
  const spread: number[] = [];
  for (let step = 0; step < steps; step += 1) {
    const logs = rows.map((row) => Math.log10(row[step]));
    const mid = median(logs);
    center.push(round4(mid));
    spread.push(round4(mad(logs, mid)));
  }
  return { center, spread };
}

/** Where the sample window starts, given the baseline window. A recording too
 *  short to spare the settle time keeps whatever follows the baseline. */
export function sampleStart(baselineSeconds: number, durationSeconds: number): number {
  if (baselineSeconds <= 0) return 0;
  const settled = baselineSeconds + SETTLE_SECONDS;
  return settled < durationSeconds - 30 ? settled : baselineSeconds;
}

export function computeFingerprint(
  data: ScanData,
  options: { baselineSeconds: number; mode: RecordingMode },
): Fingerprint {
  const baselineSeconds = Math.max(0, options.baselineSeconds);
  const sensors: Fingerprint["sensors"] = {};

  let duration = 0;
  for (const id of SENSOR_IDS) {
    const scans = data.sensors[id];
    if (scans?.t.length) duration = Math.max(duration, scans.t[scans.t.length - 1]);
  }
  const start = sampleStart(baselineSeconds, duration);

  for (const id of SENSOR_IDS) {
    const scans = data.sensors[id];
    if (!scans || scans.t.length === 0) continue;

    const sampleRows = scans.r.filter((_, i) => scans.t[i] >= start);
    const baselineRows =
      baselineSeconds > 0 ? scans.r.filter((_, i) => scans.t[i] < baselineSeconds) : [];
    // A baseline window with no scans in it (longer than the file) is no baseline.
    const rows = sampleRows.length > 0 ? sampleRows : scans.r;

    const sample = stepMedians(rows);
    const fingerprint: SensorFingerprint = {
      sample: sample.center,
      baseline: baselineRows.length >= 3 ? stepMedians(baselineRows).center : null,
      spread: sample.spread,
      scans: rows.length,
    };
    sensors[id] = fingerprint;
  }

  const inWindow = (values: number[]) =>
    values.filter((value, i) => data.env.t[i] >= start && Number.isFinite(value) && value !== 0);
  const envMedian = (values: number[]) => {
    const picked = inWindow(values);
    return picked.length ? Math.round(median(picked) * 100) / 100 : null;
  };

  return {
    version: 1,
    profileKey: profileKey(data.heater),
    sensors,
    env: {
      tempC: envMedian(data.env.temp),
      humidityPct: envMedian(data.env.hum),
      pressureHpa: envMedian(data.env.pres),
    },
  };
}

export type Response = {
  /** log10(sample / baseline) per heater step, per sensor. */
  sensors: Partial<Record<SensorId, number[]>>;
  /** Which baseline was used. */
  source: "own" | "reference";
  /** RMS of the response across every step, log10 units. */
  strength: number;
  faint: boolean;
};

/** A fingerprint's response against its own baseline window or, failing that,
 *  a reference recording made by the same node with the same heater profiles.
 *  Null when neither exists — there is then nothing to compare. */
export function responseOf(
  fingerprint: Fingerprint,
  reference?: Fingerprint | null,
): Response | null {
  const sensors: Response["sensors"] = {};
  let source: Response["source"] = "own";
  const all: number[] = [];

  const usable =
    reference && reference.profileKey === fingerprint.profileKey ? reference : null;

  for (const id of SENSOR_IDS) {
    const own = fingerprint.sensors[id];
    if (!own) continue;
    let base = own.baseline;
    if (!base) {
      base = usable?.sensors[id]?.sample ?? null;
      if (base) source = "reference";
    }
    if (!base || base.length !== own.sample.length) continue;
    const delta = own.sample.map((value, step) => round4(value - base[step]));
    sensors[id] = delta;
    all.push(...delta);
  }

  if (all.length === 0) return null;
  const strength = Math.sqrt(all.reduce((sum, v) => sum + v * v, 0) / all.length);
  return { sensors, source, strength: round4(strength), faint: strength < FAINT_RESPONSE };
}

/** Remove each sensor's mean response, leaving only how it varies across
 *  the heater steps. */
function centered(values: number[]): number[] {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return values.map((v) => v - mean);
}

/** How alike two responses are in shape, over the sensors both have, 0–100.
 *
 *  Almost every smell lowers a gas sensor's resistance at every heater step,
 *  so raw responses all point roughly the same way and plain cosine rates
 *  unrelated smells 85–90% alike. Comparing each sensor's response with its
 *  mean removed (a correlation, per sensor) keeps only the pattern across
 *  temperatures — which is what tells smells apart. Overall strength is
 *  ignored on purpose: a strong and a weak cup of the same coffee should
 *  match. Null when they share no sensor or either is too faint to have a
 *  direction. */
export function similarity(a: Response, b: Response): number | null {
  if (a.faint || b.faint) return null;
  const va: number[] = [];
  const vb: number[] = [];
  for (const id of SENSOR_IDS) {
    const sa = a.sensors[id];
    const sb = b.sensors[id];
    if (!sa || !sb || sa.length !== sb.length) continue;
    va.push(...centered(sa));
    vb.push(...centered(sb));
  }
  if (va.length === 0) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < va.length; i += 1) {
    dot += va[i] * vb[i];
    na += va[i] * va[i];
    nb += vb[i] * vb[i];
  }
  if (na === 0 || nb === 0) return null;
  return Math.round(Math.max(0, dot / Math.sqrt(na * nb)) * 100);
}

export type Candidate = {
  id: string;
  title: string;
  label: string | null;
  fingerprint: Fingerprint;
};

export type Match = { id: string; title: string; label: string | null; score: number };

/** Rank other recordings by similarity. Only recordings with the same heater
 *  profiles are comparable; the rest are skipped rather than scored. */
export function rankMatches(
  target: Fingerprint,
  candidates: Candidate[],
  reference: Fingerprint | null,
  limit = 5,
): Match[] {
  const response = responseOf(target, reference);
  if (!response) return [];
  const matches: Match[] = [];
  for (const candidate of candidates) {
    if (candidate.fingerprint.profileKey !== target.profileKey) continue;
    const other = responseOf(candidate.fingerprint, reference);
    if (!other) continue;
    const score = similarity(response, other);
    if (score === null) continue;
    matches.push({ id: candidate.id, title: candidate.title, label: candidate.label, score });
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Below this, the closest recording is not close enough to name the smell. */
export const SUGGEST_MIN_SCORE = 70;

/** The label of the closest labelled recording, if it is close enough. */
export function suggestLabel(matches: Match[]): { label: string; score: number } | null {
  const best = matches.find((match) => match.label);
  return best?.label && best.score >= SUGGEST_MIN_SCORE
    ? { label: best.label, score: best.score }
    : null;
}

// ---------------------------------------------------------------- timeline

/** Each scan reduced to one number: mean log10 resistance across its steps. */
function levels(rows: number[][]): number[] {
  return rows.map(
    (row) => row.reduce((sum, ohms) => sum + Math.log10(ohms), 0) / row.length,
  );
}

/** Per-sensor level over time as % change in resistance from that sensor's
 *  own median, so two sensors with different absolute resistances share one
 *  axis. Thinned to at most `maxPoints` per sensor. */
export function buildTimeline(data: ScanData, maxPoints = 400): Timeline {
  const timeline: Timeline = {};
  for (const id of SENSOR_IDS) {
    const scans = data.sensors[id];
    if (!scans || scans.t.length === 0) continue;
    const level = levels(scans.r);
    const center = median(level);
    const stride = Math.max(1, Math.ceil(level.length / maxPoints));
    const points = [];
    for (let i = 0; i < level.length; i += stride) {
      points.push({
        t: scans.t[i],
        pct: Math.round((10 ** (level[i] - center) - 1) * 1000) / 10,
      });
    }
    timeline[id] = points;
  }
  return timeline;
}

// -------------------------------------------------------- change detection

/** How far back the rolling baseline looks, in scans (~30 min at 11 s/scan). */
const WINDOW = 160;
/** Scans of history needed before anything can be flagged (~5 min). */
const MIN_HISTORY = 15;
/** Departure, in robust standard deviations, that counts as a change. */
const THRESHOLD = 6;
/** A change must last this many scans to be an event rather than a blip. */
const MIN_RUN = 3;
/** The quietest a baseline is allowed to look, in log10 units. Without a
 *  floor, a perfectly still room turns the first ripple into an event. */
const MIN_SIGMA = 0.002;

/** Flag stretches where the air departs from the recording's own recent
 *  normal. Works with no labels at all, which is what makes it the first
 *  useful thing a space recording can say. */
export function detectChanges(data: ScanData): ChangeEvent[] {
  const present = SENSOR_IDS.map((id) => data.sensors[id]).filter(
    (scans): scans is NonNullable<typeof scans> => !!scans && scans.t.length > 0,
  );
  if (present.length === 0) return [];

  // Combine sensors scan-for-scan; they run the same scan length in step.
  const length = Math.min(...present.map((scans) => scans.t.length));
  const perSensor = present.map((scans) => levels(scans.r));
  const level = Array.from(
    { length },
    (_, i) => perSensor.reduce((sum, series) => sum + series[i], 0) / perSensor.length,
  );
  const time = present[0].t;

  const history: number[] = [];
  const events: ChangeEvent[] = [];
  let run: { start: number; end: number; peak: number } | null = null;
  let flaggedInARow = 0;

  const close = () => {
    if (run && run.end - run.start + 1 >= MIN_RUN) {
      events.push({
        startS: time[run.start],
        endS: time[run.end],
        peakZ: Math.round(Math.abs(run.peak) * 10) / 10,
        direction: run.peak < 0 ? "drop" : "rise",
      });
    }
    run = null;
  };

  for (let i = 0; i < length; i += 1) {
    // Warm-up is not a change in the air: the sensors are still heating.
    if (time[i] < SETTLE_SECONDS) continue;
    if (history.length < MIN_HISTORY) {
      history.push(level[i]);
      continue;
    }
    const recent = history.slice(-WINDOW);
    const center = median(recent);
    const sigma = Math.max(1.4826 * mad(recent, center), MIN_SIGMA);
    const z = (level[i] - center) / sigma;

    if (Math.abs(z) >= THRESHOLD) {
      flaggedInARow += 1;
      if (!run) run = { start: i, end: i, peak: z };
      run.end = i;
      if (Math.abs(z) > Math.abs(run.peak)) run.peak = z;
      // Flagged scans stay out of the baseline, or a long event would teach
      // the baseline to expect itself. But a change that never ends is the
      // new normal: after a full window, accept it and start again.
      if (flaggedInARow >= WINDOW) {
        close();
        history.length = 0;
        flaggedInARow = 0;
      }
    } else {
      flaggedInARow = 0;
      close();
      history.push(level[i]);
    }
  }
  close();
  return events;
}

/** Percent change in resistance for a log10 response value. */
export function responsePercent(logRatio: number): number {
  return Math.round((10 ** logRatio - 1) * 1000) / 10;
}
