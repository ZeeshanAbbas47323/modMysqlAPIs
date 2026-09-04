import pako from "pako";

// Deflate half of the PNG exporter, moved off the main thread.
//
// Compression is pure bytes-in/bytes-out — no canvas — so running it here
// cannot change a single pixel. What it buys is overlap: the main thread
// rasterises the next band while this worker compresses the previous one,
// and those two phases were previously serialised.

export type DeflateRequest =
  | { kind: "block"; buffer: ArrayBuffer }
  | { kind: "end" };

export type DeflateResponse =
  | { kind: "chunk"; buffer: ArrayBuffer }
  /** One block consumed — the sender may queue another. */
  | { kind: "ack" }
  | { kind: "done" }
  | { kind: "error"; message: string };

const post = (msg: DeflateResponse, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(msg, transfer);

/** Buffers we allocate ourselves, which is what the stream APIs accept. */
type Bytes = Uint8Array<ArrayBuffer>;

interface Sink {
  write(block: Bytes): Promise<void>;
  finish(): Promise<void>;
}

function nativeSink(): Sink | null {
  if (typeof CompressionStream === "undefined") return null;
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const draining = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const copy = value as Uint8Array<ArrayBuffer>;
      post({ kind: "chunk", buffer: copy.buffer }, [copy.buffer]);
    }
  })();
  return {
    async write(block) {
      // Backpressure from the compressor itself, relayed to the main thread by
      // the ack below, so blocks never pile up in the message queue.
      await writer.ready;
      await writer.write(block);
    },
    async finish() {
      await writer.close();
      await draining;
    },
  };
}

function pakoSink(): Sink {
  const d = new pako.Deflate({ level: 6 });
  d.onData = (b) => {
    const copy = new Uint8Array(b as Uint8Array) as Bytes;
    post({ kind: "chunk", buffer: copy.buffer }, [copy.buffer]);
  };
  d.onEnd = () => {};
  return {
    async write(block) {
      d.push(block, false);
    },
    async finish() {
      d.push(new Uint8Array(0), true);
      if (d.err) throw new Error("Failed to compress the PNG.");
    },
  };
}

let sink: Sink | null = null;
let queue: Promise<void> = Promise.resolve();

self.onmessage = (e: MessageEvent<DeflateRequest>) => {
  const msg = e.data;
  if (!sink) sink = nativeSink() ?? pakoSink();
  const s = sink;
  // Serialise the async writes: deflate output order defines the file.
  queue = queue.then(async () => {
    try {
      if (msg.kind === "block") {
        await s.write(new Uint8Array(msg.buffer) as Bytes);
        post({ kind: "ack" });
      } else {
        await s.finish();
        post({ kind: "done" });
      }
    } catch (err) {
      post({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  });
};
