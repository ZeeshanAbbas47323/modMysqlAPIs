import { existsSync } from "node:fs";
import { GlobalFonts } from "@napi-rs/canvas";
import { config } from "./config.js";

// Font registration.
//
// A family Skia cannot resolve is substituted silently, so a missing font means
// real orders print in the wrong typeface with nothing in the logs to say so.
// Everything the builder can offer has to be registered before the first job.

/**
 * Helvetica ships with neither Linux nor Windows. The builder's stack for it is
 * "Helvetica, Arial, sans-serif", so a Windows browser already renders it as
 * Arial — pointing the name at Arial here matches what the shopper saw rather
 * than inventing a third look.
 */
const HELVETICA_SUBSTITUTES = [
  "/usr/share/fonts/truetype/msttcorefonts/Arial.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
  "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
];

export function registerFonts() {
  const loaded = GlobalFonts.loadFontsFromDir(config.fontsDir);

  if (!GlobalFonts.has("Helvetica")) {
    const path = HELVETICA_SUBSTITUTES.find((p) => existsSync(p));
    if (path) GlobalFonts.registerFromPath(path, "Helvetica");
  }

  return loaded;
}

/** Families the builder assumes exist; a gap here is a print defect. */
export function missingCoreFamilies() {
  return ["Arial", "Impact", "Helvetica"].filter((f) => !GlobalFonts.has(f));
}
