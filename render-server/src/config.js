import { readFileSync } from "node:fs";

// Configuration comes from /opt/gangsheet/.env — the same file the setup guide
// creates. Loaded by hand rather than with dotenv so the worker has exactly one
// dependency (the canvas binding) and nothing else to keep current.

function loadEnvFile(path) {
  try {
    for (const raw of readFileSync(path, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      // Strip an inline comment, but only when it is clearly one: a value may
      // legitimately contain "#".
      const hash = value.indexOf(" #");
      if (hash > 0) value = value.slice(0, hash).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // Absent file is fine when the environment is supplied some other way.
  }
}

loadEnvFile(process.env.RENDER_ENV_FILE ?? "/opt/gangsheet/.env");

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

/** Bunny's Storage API host — never the CDN hostname, which rejects writes. */
function storageHost() {
  const region = process.env.BUNNY_STORAGE_REGION?.trim().toLowerCase();
  return region ? `https://${region}.storage.bunnycdn.com` : "https://storage.bunnycdn.com";
}

export const config = {
  /** Where the app server lives, e.g. https://builder.modfirst.com */
  appOrigin: (process.env.RENDER_APP_ORIGIN ?? "").replace(/\/+$/, ""),
  workerSecret: process.env.RENDER_WORKER_SECRET ?? "",
  workerId: process.env.RENDER_WORKER_ID ?? `worker-${process.pid}`,
  concurrency: Math.max(1, Number(process.env.RENDER_CONCURRENCY ?? 4)),
  /** How long to wait before asking for work again when the queue is empty. */
  idlePollMs: Number(process.env.RENDER_IDLE_POLL_MS ?? 2000),
  fontsDir: process.env.RENDER_FONTS_DIR ?? "/opt/gangsheet/fonts",
  storage: {
    host: storageHost(),
    zone: required("BUNNY_STORAGE_ZONE"),
    accessKey: required("BUNNY_STORAGE_ACCESS_KEY"),
  },
};

export function assertConfigured() {
  if (!config.appOrigin) throw new Error("Missing required env var RENDER_APP_ORIGIN");
  if (config.workerSecret.length < 32) {
    throw new Error("RENDER_WORKER_SECRET is missing or shorter than 32 characters");
  }
}
