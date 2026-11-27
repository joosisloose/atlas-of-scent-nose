"""Write synthetic Virtual Nose recordings for testing the analysis pipeline.

    python3 make_samples.py <output folder>

These are NOT real sensor data. They imitate the node's CSV exactly (same
columns, interleaved sensors, 1 row per heater step) and roughly imitate a
BME690: resistance falls as the heater gets hotter, climbs during warm-up,
drifts slowly, and drops when reducing gases arrive. Each "smell" is a made-up
per-step pull chosen so different smells have different shapes. Real
fingerprints will look different; replace these once the node is running.
"""
import math
import os
import random
import sys
from datetime import datetime, timedelta

HEADER = ("timestamp,uptime_ms,node_id,session,sensor,scan,step,heater_c,gas_ohm,"
          "temp_c,humidity_pct,pressure_hpa,heat_stable")
TEMPS = {
    "A": [320, 100, 100, 100, 200, 200, 200, 320, 320, 320],
    "B": [110, 140, 170, 200, 230, 260, 290, 320, 350, 380],
}
SCAN_S = 10.78
NODE = "test-node"
# Each physical sensor reads a little off the nominal curve. Fixed per node,
# so recordings from the same node are comparable, as on real hardware.
SENSOR_BIAS = {"A": 1.07, "B": 0.94}

# Per-step log10 change in resistance at full strength (negative = drop).
SMELLS = {
    "coffee": {
        "A": [-0.30, -0.05, -0.06, -0.08, -0.18, -0.20, -0.21, -0.31, -0.32, -0.32],
        "B": [-0.04, -0.08, -0.12, -0.17, -0.22, -0.26, -0.29, -0.31, -0.30, -0.27],
    },
    "apple": {
        "A": [-0.12, -0.20, -0.22, -0.23, -0.17, -0.16, -0.15, -0.11, -0.12, -0.12],
        "B": [-0.21, -0.23, -0.22, -0.19, -0.15, -0.12, -0.10, -0.09, -0.08, -0.07],
    },
    "bread": {
        "A": [-0.22, -0.10, -0.11, -0.12, -0.24, -0.25, -0.25, -0.22, -0.22, -0.21],
        "B": [-0.08, -0.12, -0.17, -0.22, -0.25, -0.25, -0.23, -0.20, -0.17, -0.14],
    },
    "gasoline": {
        "A": [-0.38, -0.02, -0.02, -0.03, -0.10, -0.11, -0.11, -0.39, -0.40, -0.40],
        "B": [-0.01, -0.02, -0.03, -0.05, -0.09, -0.15, -0.23, -0.31, -0.37, -0.41],
    },
}


def clean_air(sensor, step):
    return 4_000_000 * math.exp(-TEMPS[sensor][step] / 90) + 20_000


def recording(path, session, start, minutes, smell_at, env, seed, noise=0.004):
    """smell_at(t_seconds) -> list of (smell, strength)."""
    rnd = random.Random(seed)
    scans = int(minutes * 60 / SCAN_S)
    rows = [HEADER]
    for scan in range(scans):
        for sensor in ("A", "B"):
            for step in range(10):
                t = scan * SCAN_S + step * 1.0 + (0.5 if sensor == "B" else 0)
                warm = -0.35 * math.exp(-t / 50)          # climbs during warm-up
                drift = -0.015 * t / 3600                 # slow downward drift
                pull = sum(SMELLS[s][sensor][step] * k for s, k in smell_at(t))
                wobble = rnd.gauss(0, noise)
                ohms = clean_air(sensor, step) * SENSOR_BIAS[sensor] * 10 ** (warm + drift + pull + wobble)
                temp_c, rh, hpa = env(t)
                stamp = (start + timedelta(seconds=t)).strftime("%Y-%m-%dT%H:%M:%S")
                rows.append(",".join([
                    stamp, str(int(2400 + t * 1000)), NODE, str(session), sensor,
                    str(scan), str(step), str(TEMPS[sensor][step]), f"{ohms:.0f}",
                    f"{temp_c + rnd.gauss(0, 0.03):.2f}", f"{rh + rnd.gauss(0, 0.1):.2f}",
                    f"{hpa + rnd.gauss(0, 0.02):.2f}", "1",
                ]))
    with open(path, "w", newline="") as f:
        f.write("\r\n".join(rows) + "\r\n")   # the OpenLog writes CRLF


def ramp(t, start, rise=90):
    """0 before `start`, easing to 1 over `rise` seconds."""
    return 0.0 if t < start else 1 - math.exp(-(t - start) / rise)


def main(out):
    os.makedirs(out, exist_ok=True)
    day = datetime(2026, 11, 14)
    outdoors = lambda t: (17.8, 61.0, 1016.2)
    indoors = lambda t: (22.6, 48.0, 1016.0)

    # 1. Clean-air reference: outdoors, nothing going on.
    recording(f"{out}/S0000001.CSV", 1, day.replace(hour=9, minute=2), 20,
              lambda t: [], outdoors, seed=1)

    # 2. Jar: coffee beans, 5 min empty jar first.
    recording(f"{out}/S0000002.CSV", 2, day.replace(hour=9, minute=40), 15,
              lambda t: [("coffee", ramp(t, 300))], indoors, seed=2)

    # 3. Jar: a second, weaker coffee sample — should match #2.
    recording(f"{out}/S0000003.CSV", 3, day.replace(hour=10, minute=5), 15,
              lambda t: [("coffee", 0.6 * ramp(t, 300))], indoors, seed=3)

    # 4. Jar: cut apple.
    recording(f"{out}/S0000004.CSV", 4, day.replace(hour=10, minute=30), 15,
              lambda t: [("apple", 0.8 * ramp(t, 300))], indoors, seed=4)

    # 5. Space: garage, 30 min. Faint background, then a car runs ~8 min.
    garage_env = lambda t: (15.5, 66.0, 1015.8)
    recording(f"{out}/S0000005.CSV", 5, day.replace(hour=14, minute=12), 30,
              lambda t: [("gasoline", 0.25 + (0.7 * ramp(t, 900, 40) if t < 1380 else
                                              0.7 * math.exp(-(t - 1380) / 120)))],
              garage_env, seed=5)

    # 6. Space: kitchen while bread bakes; humidity rises with the oven.
    recording(f"{out}/S0000006.CSV", 6, day.replace(hour=17, minute=45), 25,
              lambda t: [("bread", 0.9 * ramp(t, 360, 300))],
              lambda t: (23.0 + 2.5 * ramp(t, 360, 600), 47.0 + 8 * ramp(t, 360, 600), 1015.5),
              seed=6)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else ".")
