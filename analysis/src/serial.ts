// Talking to a Virtual Nose node over USB, from the browser (Web Serial).
//
// The firmware answers three commands (see hardware/virtual-nose/README.md):
//   L            -> BEGIN LIST / FILE,<name>,<bytes>,<start>,<current?> ... / SPACE,<used>,<total> / END LIST
//   D <name>     -> BEGIN <name> / <full CSV> / END <name>
//   X <name>     -> DELETED <name>   or   ERROR <reason>
// Sensor rows are echoed between commands, so every reader skips lines until
// it sees the BEGIN it is waiting for.
//
// The parsing here is pure so it can be tested; NodeLink wraps the port.

export type NodeFile = {
  name: string;
  bytes: number;
  /** Start time from the node's clock, "YYYY-MM-DDTHH:MM:SS", or null. */
  startedAt: string | null;
  /** The recording running right now (cannot be deleted). */
  current: boolean;
};

export type NodeListing = { files: NodeFile[]; usedBytes: number; totalBytes: number };

const FILE_NAME = /^S\d{7}\.CSV$/;

export function isRecordingName(name: string): boolean {
  return FILE_NAME.test(name);
}

/** Parse the lines of an L reply (BEGIN LIST and END LIST excluded). */
export function parseListing(lines: string[]): NodeListing {
  const files: NodeFile[] = [];
  let usedBytes = 0;
  let totalBytes = 0;
  for (const line of lines) {
    const parts = line.split(",");
    if (parts[0] === "FILE" && isRecordingName(parts[1] ?? "")) {
      files.push({
        name: parts[1],
        bytes: Number(parts[2]) || 0,
        startedAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(parts[3] ?? "") ? parts[3] : null,
        current: parts[4] === "current",
      });
    } else if (parts[0] === "SPACE") {
      usedBytes = Number(parts[1]) || 0;
      totalBytes = Number(parts[2]) || 0;
    }
  }
  // Newest first: the session number in the name only ever goes up.
  files.sort((a, b) => b.name.localeCompare(a.name));
  return { files, usedBytes, totalBytes };
}

/** Collects the lines between a start marker and an end marker. */
export class LineCollector {
  private lines: string[] = [];
  private started = false;
  done = false;
  error: string | null = null;

  constructor(
    private readonly begin: string,
    private readonly end: string,
  ) {}

  /** Feed one line; returns true once the end marker has arrived. */
  push(line: string): boolean {
    if (this.done) return true;
    if (!this.started) {
      if (line === this.begin) this.started = true;
      else if (line.startsWith("ERROR")) {
        this.error = line.slice(5).trim() || "error";
        this.done = true;
      }
      return this.done;
    }
    if (line === this.end) {
      this.done = true;
      return true;
    }
    this.lines.push(line);
    return false;
  }

  result(): string[] {
    return this.lines;
  }
}

/** Splits a stream of text chunks into lines, without the line endings. */
export class LineSplitter {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const parts = this.buffer.split("\n");
    this.buffer = parts.pop() ?? "";
    return parts.map((line) => line.replace(/\r$/, ""));
  }
}

// --------------------------------------------------------- Web Serial glue
//
// Minimal types: Web Serial is not in TypeScript's DOM library.

type SerialPortLike = {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
};

type SerialLike = { requestPort(): Promise<SerialPortLike> };

export function webSerialAvailable(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

export class NodeLink {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private splitter = new LineSplitter();
  private decoder = new TextDecoder();
  private waiting: ((line: string) => void) | null = null;
  private pending: string[] = [];
  private closed = false;

  private constructor(private readonly port: SerialPortLike) {}

  /** Asks the browser for the port (shows its picker) and opens it. */
  static async connect(): Promise<NodeLink> {
    const serial = (navigator as unknown as { serial: SerialLike }).serial;
    const port = await serial.requestPort();
    await port.open({ baudRate: 115200 });
    // Hold RTS low: on some ESP32 USB modes RTS high resets the board.
    await port.setSignals?.({ dataTerminalReady: true, requestToSend: false }).catch(() => {});
    const link = new NodeLink(port);
    link.pump();
    return link;
  }

  private async pump() {
    if (!this.port.readable) return;
    this.reader = this.port.readable.getReader();
    try {
      while (!this.closed) {
        const { value, done } = await this.reader.read();
        if (done) break;
        for (const line of this.splitter.push(this.decoder.decode(value, { stream: true }))) {
          if (this.waiting) this.waiting(line);
          else if (this.pending.length < 50) this.pending.push(line);
        }
      }
    } catch {
      // Port unplugged or closed; callers time out.
    }
  }

  private async send(command: string) {
    if (!this.port.writable) throw new Error("not writable");
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(new TextEncoder().encode(`${command}\n`));
    } finally {
      writer.releaseLock();
    }
  }

  /** Sends a command and gathers its reply. Times out when the node goes
   *  quiet for `idleMs` before the reply has finished. */
  private request(command: string, collector: LineCollector, idleMs: number): Promise<string[]> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.waiting = null;
          reject(new Error("timeout"));
        }, idleMs);
      };
      this.pending = [];
      this.waiting = (line) => {
        arm();
        if (collector.push(line)) {
          clearTimeout(timer);
          this.waiting = null;
          if (collector.error) reject(new Error(collector.error));
          else resolve(collector.result());
        }
      };
      arm();
      this.send(command).catch((error) => {
        clearTimeout(timer);
        this.waiting = null;
        reject(error);
      });
    });
  }

  async list(): Promise<NodeListing> {
    // The node may have just restarted when the port opened: try twice.
    for (let attempt = 0; ; attempt += 1) {
      try {
        return parseListing(
          await this.request("L", new LineCollector("BEGIN LIST", "END LIST"), 4000),
        );
      } catch (error) {
        if (attempt >= 1) throw error;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }

  /** The recording as the CSV text the upload form parses. */
  async download(name: string): Promise<string> {
    if (!isRecordingName(name)) throw new Error("bad name");
    const lines = await this.request(
      `D ${name}`,
      new LineCollector(`BEGIN ${name}`, `END ${name}`),
      5000,
    );
    return lines.join("\n") + "\n";
  }

  async remove(name: string): Promise<void> {
    if (!isRecordingName(name)) throw new Error("bad name");
    // The reply is one line: DELETED <name> or ERROR <reason>.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error("timeout"));
      }, 4000);
      this.waiting = (line) => {
        if (line !== `DELETED ${name}` && !line.startsWith("ERROR")) return;
        clearTimeout(timer);
        this.waiting = null;
        if (line.startsWith("ERROR")) reject(new Error(line.slice(5).trim() || "error"));
        else resolve();
      };
      this.send(`X ${name}`).catch((error) => {
        clearTimeout(timer);
        this.waiting = null;
        reject(error);
      });
    });
  }

  async close() {
    this.closed = true;
    try {
      await this.reader?.cancel();
      this.reader?.releaseLock();
    } catch {
      // Already released.
    }
    try {
      await this.port.close();
    } catch {
      // Already closed or unplugged.
    }
  }
}
