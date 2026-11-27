"""Copy recordings off a Virtual Nose node over USB.

    pip install pyserial
    python pull_recordings.py --list
    python pull_recordings.py --out recordings/            # every recording
    python pull_recordings.py --out recordings/ S0000027.CSV
    python pull_recordings.py --out recordings/ --delete   # copy, check, then delete

Close the Arduino Serial Monitor first: only one program can use the port.

The node answers three commands (see firmware/virtual_nose/virtual_nose.ino):
  L          BEGIN LIST / FILE,<name>,<bytes>,<start>,<current?> / SPACE,... / END LIST
  D <name>   BEGIN <name> / <CSV> / END <name>
  X <name>   DELETED <name>  or  ERROR <reason>
Sensor rows are echoed between replies, so each reply is read from its
BEGIN marker. With --delete, a recording is removed from the node only after
it has been saved and the saved copy holds at least one data row.
"""
import argparse
import glob
import os
import re
import sys
import time

try:
    import serial  # pyserial
except ImportError:
    sys.exit("Needs pyserial: pip install pyserial")

NAME = re.compile(r"^S\d{7}\.CSV$")


def find_port():
    ports = sorted(glob.glob("/dev/cu.usbmodem*") + glob.glob("/dev/ttyACM*"))
    if len(ports) == 1:
        return ports[0]
    if not ports:
        sys.exit("No node found. Plug it in, or pass --port (on Windows: --port COM3).")
    sys.exit("Several ports found; pass one with --port: " + ", ".join(ports))


class Node:
    def __init__(self, port):
        self.s = serial.Serial(port, 115200, timeout=0.5)
        try:
            # Hold RTS low: on some ESP32 USB modes RTS high resets the board.
            self.s.dtr = True
            self.s.rts = False
        except OSError:
            pass  # a port without modem lines (an adapter or a test pty)
        time.sleep(0.5)

    def lines(self, idle_s):
        """Yield lines until the node is quiet for idle_s seconds."""
        quiet_since = time.time()
        buf = b""
        while time.time() - quiet_since < idle_s:
            chunk = self.s.read(4096)
            if not chunk:
                continue
            quiet_since = time.time()
            buf += chunk
            *done, buf = buf.split(b"\n")
            for raw in done:
                yield raw.decode("utf-8", "replace").rstrip("\r")

    def request(self, command, begin, end, idle_s=5.0):
        self.s.reset_input_buffer()
        self.s.write((command + "\n").encode())
        out, started = [], False
        for line in self.lines(idle_s):
            if not started:
                if line == begin:
                    started = True
                elif line.startswith("ERROR"):
                    raise RuntimeError(line[5:].strip() or "error")
                continue
            if line == end:
                return out
            out.append(line)
        raise TimeoutError(f"no complete reply to {command!r}")

    def list(self):
        for attempt in range(2):  # the node may have just restarted
            try:
                rows = self.request("L", "BEGIN LIST", "END LIST", 4.0)
                break
            except TimeoutError:
                if attempt:
                    raise
                time.sleep(2.5)
        files = []
        for row in rows:
            p = row.split(",")
            if p[0] == "FILE" and len(p) >= 5 and NAME.match(p[1]):
                files.append({"name": p[1], "bytes": int(p[2] or 0),
                              "start": p[3] or None, "current": p[4] == "current"})
        return sorted(files, key=lambda f: f["name"])

    def download(self, name):
        return self.request(f"D {name}", f"BEGIN {name}", f"END {name}")

    def delete(self, name):
        self.s.reset_input_buffer()
        self.s.write(f"X {name}\n".encode())
        for line in self.lines(4.0):
            if line == f"DELETED {name}":
                return
            if line.startswith("ERROR"):
                raise RuntimeError(line[5:].strip())
        raise TimeoutError(f"no reply to delete {name}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("names", nargs="*", help="recordings to copy (default: all)")
    ap.add_argument("--port", help="serial port (default: the one node found)")
    ap.add_argument("--out", default=".", help="folder to save into")
    ap.add_argument("--list", action="store_true", help="only list what is on the node")
    ap.add_argument("--delete", action="store_true",
                    help="delete each recording from the node after saving it")
    a = ap.parse_args()

    node = Node(a.port or find_port())
    files = node.list()
    if a.list or not files:
        for f in files:
            print(f"{f['name']}  {f['bytes'] // 1024:>6} KB  {f['start'] or 'no clock'}"
                  f"{'  (recording now)' if f['current'] else ''}")
        if not files:
            print("No recordings on the node.")
        return

    wanted = set(a.names) or {f["name"] for f in files}
    os.makedirs(a.out, exist_ok=True)
    for f in files:
        if f["name"] not in wanted:
            continue
        lines = node.download(f["name"])
        rows = len(lines) - 1  # minus the header
        path = os.path.join(a.out, f["name"])
        with open(path, "w", newline="") as fh:
            fh.write("\n".join(lines) + "\n")
        print(f"saved {path}  ({rows} rows)")
        if a.delete:
            if f["current"]:
                print(f"  kept on node: {f['name']} is still recording")
            elif rows <= 0:
                print(f"  kept on node: the saved copy of {f['name']} has no rows")
            else:
                node.delete(f["name"])
                print(f"  deleted {f['name']} from the node")


if __name__ == "__main__":
    main()
