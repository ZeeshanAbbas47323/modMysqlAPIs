import { assertConfigured, config } from "./config.js";
import { missingCoreFamilies, registerFonts } from "./fonts.js";
import { claimJob, completeJob, failJob, reportProgress } from "./api.js";
import { ping } from "./storage.js";
import { renderJob } from "./render.js";

// Render worker.
//
// Polls the app for a job, rasterises it, writes the files to Bunny, reports
// back. Nothing else: no database, no inbound HTTP, no public address.

const log = (...args) => console.log(new Date().toISOString(), ...args);

/** Kept alive while a render runs, so the app does not assume the worker died. */
function startHeartbeat(jobId) {
  let progress = 0;
  let stage = "starting";
  const timer = setInterval(() => {
    reportProgress(jobId, progress, stage).catch((err) =>
      log("heartbeat failed:", err.message)
    );
  }, 15_000);
  return {
    update(p, s) {
      progress = p;
      stage = s;
    },
    stop() {
      clearInterval(timer);
    },
  };
}

async function runOne(job) {
  const started = Date.now();
  log(`job ${job.id} (order ${job.orderId}) claimed`);
  const beat = startHeartbeat(job.id);
  try {
    const artifacts = await renderJob(job.payload, (progress, stage) => {
      beat.update(progress, stage);
    });
    beat.stop();
    await completeJob(job.id, artifacts);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    log(`job ${job.id} done in ${secs}s —`, artifacts.map((a) => a.name).join(", "));
  } catch (err) {
    beat.stop();
    // A missing asset or malformed payload will fail identically on every
    // retry, so it is closed out rather than cycled through the queue.
    const retryable = !/asset|payload|unsupported/i.test(err.message);
    log(`job ${job.id} FAILED (${retryable ? "will retry" : "terminal"}):`, err.message);
    await failJob(job.id, err.message, retryable).catch((e) =>
      log("could not report failure:", e.message)
    );
  }
}

async function main() {
  assertConfigured();

  const loaded = registerFonts();
  const missing = missingCoreFamilies();
  if (missing.length) {
    // Refuse to start rather than print thousands of sheets in a fallback face.
    throw new Error(`fonts not registered: ${missing.join(", ")}`);
  }
  log(`fonts: ${loaded} loaded from ${config.fontsDir}, core families present`);
  await ping();
  log(`storage: ${config.storage.host}/${config.storage.zone} reachable`);
  log(`worker ${config.workerId} up — concurrency ${config.concurrency}`);

  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (stopping) process.exit(1);
      stopping = true;
      log(`${sig} received — finishing current jobs, then exiting`);
    });
  }

  // One loop per slot. Each takes its own job, so a long sheet never blocks a
  // short one behind it.
  const slots = Array.from({ length: config.concurrency }, async () => {
    while (!stopping) {
      let job = null;
      try {
        job = await claimJob();
      } catch (err) {
        log("claim failed:", err.message);
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      if (!job) {
        await new Promise((r) => setTimeout(r, config.idlePollMs));
        continue;
      }
      await runOne(job);
    }
  });

  await Promise.all(slots);
  log("worker stopped");
}

main().catch((err) => {
  log("fatal:", err.message);
  process.exit(1);
});
