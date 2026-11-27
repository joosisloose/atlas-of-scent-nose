import { describe, expect, it } from "vitest";
import { MAX_STORED_SCANS, binScans, parseRecordingCsv } from "../src/parse";
import {
  buildTimeline,
  computeFingerprint,
  detectChanges,
  rankMatches,
  responseOf,
  similarity,
  suggestLabel,
} from "../src/fingerprint";
import { normalizeLabel, parseNodeTimestamp, parseScanData } from "../src/payload";
import type { ScanData } from "../src/types";
import { LineCollector, LineSplitter, isRecordingName, parseListing } from "../src/serial";

// ------------------------------------------------------------ a fake node
//
// Stands in for the hardware: writes the same CSV the firmware does. Clean
// air gives each heater step a fixed resistance; a "smell" pulls resistance
// down by a different fraction at each step, which is the whole premise of
// the fingerprint. Noise is deterministic so the tests are.

const HEADER =
  "timestamp,uptime_ms,node_id,session,sensor,scan,step,heater_c,gas_ohm,temp_c,humidity_pct,pressure_hpa,heat_stable";
const TEMPS = {
  A: [320, 100, 100, 100, 200, 200, 200, 320, 320, 320],
  B: [110, 140, 170, 200, 230, 260, 290, 320, 350, 380],
};
const SCAN_MS = 10780;

function cleanAir(sensor: "A" | "B", step: number): number {
  const temp = TEMPS[sensor][step];
  // Hotter plate, lower resistance — roughly how these sensors behave.
  return 4_000_000 * Math.exp(-temp / 90) + 20_000;
}

// Per-step pull of each smell, as log10 change; negative = resistance drops.
const SMELLS: Record<string, { A: number[]; B: number[] }> = {
  coffee: {
    A: [-0.30, -0.05, -0.06, -0.08, -0.18, -0.2, -0.21, -0.31, -0.32, -0.32],
    B: [-0.04, -0.08, -0.12, -0.17, -0.22, -0.26, -0.29, -0.31, -0.3, -0.27],
  },
  citrus: {
    A: [-0.1, -0.22, -0.24, -0.26, -0.2, -0.19, -0.18, -0.09, -0.1, -0.1],
    B: [-0.25, -0.26, -0.24, -0.2, -0.16, -0.12, -0.1, -0.08, -0.07, -0.06],
  },
};

function noise(seed: number): number {
  // Small deterministic wobble in [-1, 1].
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function makeCsv(options: {
  scans: number;
  /** Returns the smell and its strength (0–1) present at a given scan. */
  smellAt?: (scan: number) => { name: string; strength: number } | null;
  sensors?: ("A" | "B")[];
  noiseLevel?: number;
  seed?: number;
}): string {
  const sensors = options.sensors ?? ["A", "B"];
  const level = options.noiseLevel ?? 0.002;
  const lines = [HEADER];
  for (let scan = 0; scan < options.scans; scan += 1) {
    const smell = options.smellAt?.(scan) ?? null;
    for (const sensor of sensors) {
      for (let step = 0; step < 10; step += 1) {
        const pull = smell ? SMELLS[smell.name][sensor][step] * smell.strength : 0;
        const wobble =
          noise((options.seed ?? 1) * 1000 + scan * 31 + step * 7 + (sensor === "A" ? 0 : 3)) *
          level;
        const ohms = cleanAir(sensor, step) * 10 ** (pull + wobble);
        const uptime = 2000 + scan * SCAN_MS + step * 1000;
        const sec = String(Math.floor((scan * SCAN_MS) / 1000) % 60).padStart(2, "0");
        const min = String(Math.floor((scan * SCAN_MS) / 60000) % 60).padStart(2, "0");
        lines.push(
          [
            `2026-11-10T08:${min}:${sec}`,
            uptime,
            "node01",
            7,
            sensor,
            scan,
            step,
            TEMPS[sensor][step],
            ohms.toFixed(0),
            "23.50",
            "52.30",
            "1012.40",
            1,
          ].join(","),
        );
      }
    }
  }
  return lines.join("\n") + "\n";
}

function parseOk(csv: string) {
  const result = parseRecordingCsv(csv);
  if (!result.ok) throw new Error(`parse failed: ${result.error}`);
  return result.recording;
}

// A jar session: ~5 min of empty jar (28 scans), then the sample.
function jarSession(smell: string, strength = 1, seed = 1) {
  return parseOk(
    makeCsv({
      scans: 75,
      seed,
      smellAt: (scan) => (scan >= 28 ? { name: smell, strength } : null),
    }),
  );
}

const JAR = { baselineSeconds: 300, mode: "jar" as const };

// ------------------------------------------------------------------ parse

describe("parseRecordingCsv", () => {
  it("groups rows back into complete scans for both sensors", () => {
    const recording = parseOk(makeCsv({ scans: 12 }));
    expect(recording.nodeId).toBe("node01");
    expect(recording.sessionNo).toBe(7);
    expect(recording.scanCounts).toEqual({ A: 12, B: 12 });
    expect(recording.data.heater.A).toEqual(TEMPS.A);
    expect(recording.data.heater.B).toEqual(TEMPS.B);
    expect(recording.data.sensors.A?.r[0]).toHaveLength(10);
    expect(recording.recordedAt).toBe("2026-11-10T08:00:00");
    expect(recording.durationSeconds).toBe(Math.round((11 * SCAN_MS) / 1000));
  });

  it("drops a partial first scan and a torn last line", () => {
    const lines = makeCsv({ scans: 6 }).trimEnd().split("\n");
    // Lose the first four steps of sensor A's first scan (a node powers up
    // mid-profile), and cut the final row short (the plug was pulled).
    const withoutStart = [lines[0], ...lines.slice(5)];
    withoutStart[withoutStart.length - 1] = withoutStart[withoutStart.length - 1].slice(0, 25);
    const recording = parseOk(withoutStart.join("\n"));
    expect(recording.scanCounts).toEqual({ A: 5, B: 5 });
    expect(recording.skippedRows).toBe(1);
  });

  it("reads a single-sensor recording and Windows line endings", () => {
    const csv = makeCsv({ scans: 5, sensors: ["A"] }).replace(/\n/g, "\r\n");
    const recording = parseOk(csv);
    expect(recording.scanCounts).toEqual({ A: 5 });
    expect(recording.data.sensors.B).toBeUndefined();
  });

  it("tolerates a repeated header", () => {
    const csv = makeCsv({ scans: 3 });
    const doubled = csv + csv.split("\n").slice(0, 1).join("\n") + "\n";
    expect(parseOk(doubled).scanCounts).toEqual({ A: 3, B: 3 });
  });

  it("explains what is wrong with an unusable file", () => {
    expect(parseRecordingCsv("")).toEqual({ ok: false, error: "empty" });
    expect(parseRecordingCsv("hello\nworld\n")).toEqual({ ok: false, error: "noHeader" });
    expect(parseRecordingCsv("timestamp,gas_ohm\n1,2\n")).toEqual({
      ok: false,
      error: "missingColumns",
    });
    expect(parseRecordingCsv(HEADER + "\n")).toEqual({ ok: false, error: "noScans" });
  });

  it("bins a long recording down to the storage cap", () => {
    const scans = {
      t: Array.from({ length: 4000 }, (_, i) => i * 11),
      r: Array.from({ length: 4000 }, (_, i) => [1000 + i, 2000 + i]),
    };
    const binned = binScans(scans, MAX_STORED_SCANS);
    expect(binned.t.length).toBeLessThanOrEqual(MAX_STORED_SCANS);
    expect(binned.r[0]).toHaveLength(2);
    // Three scans per bin; the median of 1000,1001,1002 is 1001.
    expect(binned.r[0][0]).toBe(1001);
  });
});

// ------------------------------------------------------------ fingerprint

describe("fingerprint and response", () => {
  it("recovers the smell's per-step pull from a jar session", () => {
    const fingerprint = computeFingerprint(jarSession("coffee").data, JAR);
    expect(fingerprint.sensors.A?.baseline).not.toBeNull();
    const response = responseOf(fingerprint);
    expect(response?.source).toBe("own");
    expect(response?.faint).toBe(false);
    response!.sensors.A!.forEach((value, step) => {
      expect(value).toBeCloseTo(SMELLS.coffee.A[step], 2);
    });
    expect(fingerprint.env.humidityPct).toBeCloseTo(52.3, 1);
  });

  it("has no response without a baseline or a reference", () => {
    const recording = parseOk(makeCsv({ scans: 40 }));
    const fingerprint = computeFingerprint(recording.data, { baselineSeconds: 0, mode: "space" });
    expect(fingerprint.sensors.A?.baseline).toBeNull();
    expect(responseOf(fingerprint)).toBeNull();
  });

  it("uses a clean-air reference recording when there is no baseline", () => {
    const space = { baselineSeconds: 0, mode: "space" as const };
    const reference = computeFingerprint(parseOk(makeCsv({ scans: 40, seed: 2 })).data, space);
    const smelly = computeFingerprint(
      parseOk(makeCsv({ scans: 40, seed: 3, smellAt: () => ({ name: "citrus", strength: 1 }) }))
        .data,
      space,
    );
    const response = responseOf(smelly, reference);
    expect(response?.source).toBe("reference");
    response!.sensors.B!.forEach((value, step) => {
      expect(value).toBeCloseTo(SMELLS.citrus.B[step], 2);
    });
  });

  it("ignores a reference recorded with different heater profiles", () => {
    const space = { baselineSeconds: 0, mode: "space" as const };
    const target = computeFingerprint(parseOk(makeCsv({ scans: 20 })).data, space);
    const other = { ...target, profileKey: "A:1-2-3" };
    expect(responseOf(target, other)).toBeNull();
  });

  it("calls clean air faint rather than matching it to something", () => {
    const fingerprint = computeFingerprint(parseOk(makeCsv({ scans: 75 })).data, JAR);
    const response = responseOf(fingerprint);
    expect(response?.faint).toBe(true);
    expect(similarity(response!, response!)).toBeNull();
  });
});

describe("matching", () => {
  const coffee1 = computeFingerprint(jarSession("coffee", 1, 1).data, JAR);
  const coffeeWeak = computeFingerprint(jarSession("coffee", 0.4, 2).data, JAR);
  const citrus = computeFingerprint(jarSession("citrus", 1, 3).data, JAR);

  it("scores the same smell high even at a different strength", () => {
    const score = similarity(responseOf(coffee1)!, responseOf(coffeeWeak)!);
    expect(score).toBeGreaterThanOrEqual(97);
  });

  it("scores a different smell clearly lower", () => {
    const same = similarity(responseOf(coffee1)!, responseOf(coffeeWeak)!)!;
    const different = similarity(responseOf(coffee1)!, responseOf(citrus)!)!;
    expect(different).toBeLessThan(same - 10);
  });

  it("compares shape, not the drop every smell shares", () => {
    // Both smells lower resistance at every step; only the pattern differs.
    // Plain cosine rates these ~85% alike; the shape comparison does not.
    expect(similarity(responseOf(coffee1)!, responseOf(citrus)!)!).toBeLessThan(40);
  });

  it("names no smell when even the closest recording is far off", () => {
    expect(suggestLabel([{ id: "1", title: "Citrus", label: "citrus peel", score: 40 }])).toBeNull();
  });

  it("ranks the library and suggests the nearest label", () => {
    const matches = rankMatches(
      coffeeWeak,
      [
        { id: "1", title: "Citrus jar", label: "citrus peel", fingerprint: citrus },
        { id: "2", title: "Coffee jar", label: "coffee", fingerprint: coffee1 },
        { id: "3", title: "Other node", label: "coffee", fingerprint: { ...coffee1, profileKey: "x" } },
      ],
      null,
    );
    expect(matches.map((match) => match.id)).toEqual(["2", "1"]);
    expect(suggestLabel(matches)).toEqual({ label: "coffee", score: matches[0].score });
  });
});

// -------------------------------------------------------- change detection

describe("detectChanges", () => {
  it("stays quiet in steady air", () => {
    const recording = parseOk(makeCsv({ scans: 300 }));
    expect(detectChanges(recording.data)).toEqual([]);
  });

  it("flags a smell arriving and leaving, as a drop", () => {
    const recording = parseOk(
      makeCsv({
        scans: 300,
        smellAt: (scan) =>
          scan >= 150 && scan < 180 ? { name: "coffee", strength: 0.5 } : null,
      }),
    );
    const events = detectChanges(recording.data);
    expect(events).toHaveLength(1);
    expect(events[0].direction).toBe("drop");
    expect(events[0].startS).toBeCloseTo((150 * SCAN_MS) / 1000, -1);
    expect(events[0].endS).toBeCloseTo((179 * SCAN_MS) / 1000, -1);
  });

  it("flags the sample going into a jar after 5 minutes of empty jar", () => {
    const events = detectChanges(jarSession("coffee", 0.6).data);
    expect(events).toHaveLength(1);
    expect(events[0].direction).toBe("drop");
    expect(events[0].startS).toBeCloseTo((28 * SCAN_MS) / 1000, -1);
  });

  it("ignores a one-scan blip", () => {
    const recording = parseOk(
      makeCsv({
        scans: 200,
        smellAt: (scan) => (scan === 120 ? { name: "coffee", strength: 0.5 } : null),
      }),
    );
    expect(detectChanges(recording.data)).toEqual([]);
  });
});

describe("buildTimeline", () => {
  it("reports each sensor as % change from its own median, thinned", () => {
    const recording = parseOk(makeCsv({ scans: 900 }));
    const timeline = buildTimeline(recording.data, 400);
    expect(timeline.A!.length).toBeLessThanOrEqual(400);
    expect(Math.abs(timeline.A![10].pct)).toBeLessThan(2);
  });
});

// ---------------------------------------------------------------- payload

describe("upload payload", () => {
  const data = parseOk(makeCsv({ scans: 6 })).data;

  it("round-trips real scan data", () => {
    expect(parseScanData(JSON.stringify(data))).toEqual(data);
  });

  it("rejects malformed scan data", () => {
    expect(parseScanData("not json")).toBeNull();
    expect(parseScanData("{}")).toBeNull();
    const ragged = JSON.parse(JSON.stringify(data)) as ScanData;
    ragged.sensors.A!.r[0] = [1, 2, 3];
    expect(parseScanData(JSON.stringify(ragged))).toBeNull();
    const negative = JSON.parse(JSON.stringify(data)) as ScanData;
    negative.sensors.A!.r[0][0] = -5;
    expect(parseScanData(JSON.stringify(negative))).toBeNull();
    const noSensors = { ...data, sensors: {} };
    expect(parseScanData(JSON.stringify(noSensors))).toBeNull();
  });

  it("accepts only the node's own timestamp format", () => {
    expect(parseNodeTimestamp("2026-11-10T08:42:00")).toBe("2026-11-10T08:42:00");
    expect(parseNodeTimestamp("yesterday")).toBeNull();
    expect(parseNodeTimestamp(null)).toBeNull();
  });

  it("normalises labels so one smell is one category", () => {
    expect(normalizeLabel("  Coffee ")).toBe("coffee");
    expect(normalizeLabel("Citrus   Peel")).toBe("citrus peel");
    expect(normalizeLabel("   ")).toBeNull();
  });
});

// ------------------------------------------------------------- node serial

describe("node serial protocol", () => {
  it("parses a file listing, newest first, ignoring stray sensor rows", () => {
    const listing = parseListing([
      "FILE,S0000014.CSV,24562,2026-11-27T11:15:18,",
      "2026-11-27T11:19:43,267576,node01,14,B,25,6,290,28438,30.68,38.23,1017.07,1",
      "FILE,S0000015.CSV,13319,,current",
      "FILE,../etc/passwd,10,,",
      "SPACE,69632,6225920",
    ]);
    expect(listing.files).toEqual([
      { name: "S0000015.CSV", bytes: 13319, startedAt: null, current: true },
      { name: "S0000014.CSV", bytes: 24562, startedAt: "2026-11-27T11:15:18", current: false },
    ]);
    expect(listing.usedBytes).toBe(69632);
    expect(listing.totalBytes).toBe(6225920);
  });

  it("collects only the lines between the markers", () => {
    const c = new LineCollector("BEGIN S0000015.CSV", "END S0000015.CSV");
    expect(c.push("2026-11-27T11:19:43,stray sensor row")).toBe(false);
    c.push("BEGIN S0000015.CSV");
    c.push("timestamp,uptime_ms");
    c.push("row 1");
    expect(c.push("END S0000015.CSV")).toBe(true);
    expect(c.result()).toEqual(["timestamp,uptime_ms", "row 1"]);
  });

  it("reports an ERROR reply", () => {
    const c = new LineCollector("BEGIN X", "END X");
    expect(c.push("ERROR no such file")).toBe(true);
    expect(c.error).toBe("no such file");
  });

  it("splits chunked serial text into lines and strips CR", () => {
    const s = new LineSplitter();
    expect(s.push("BEGIN LI")).toEqual([]);
    expect(s.push("ST\r\nFILE,S0000001.CSV,1,,\r\nEN")).toEqual(["BEGIN LIST", "FILE,S0000001.CSV,1,,"]);
    expect(s.push("D LIST\n")).toEqual(["END LIST"]);
  });

  it("feeds a dumped recording straight into the CSV parser", () => {
    const dumped = [
      HEADER,
      ...makeCsv({ scans: 20 }).trim().split("\n").slice(1),
    ].join("\n") + "\n";
    expect(parseRecordingCsv(dumped).ok).toBe(true);
    expect(isRecordingName("S0000015.CSV")).toBe(true);
    expect(isRecordingName("S15.CSV")).toBe(false);
  });
});
