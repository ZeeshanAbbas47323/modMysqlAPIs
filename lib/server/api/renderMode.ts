/**
 * Who gets server-side rendering.
 *
 * Rasterising on the render server removes the multi-minute upload from the
 * shopper's connection, but it draws with a different engine than the browser
 * does. Until a few real orders have been compared side by side, the safe
 * position is that the team can use it and customers cannot.
 *
 *   off    nobody — the browser renders, as it always has (default)
 *   optin  only a builder opened with ?serverRender=1
 *   on     everyone
 */
export type RenderMode = "off" | "optin" | "on";

export function renderMode(): RenderMode {
  const raw = (process.env.RENDER_MODE ?? "").trim().toLowerCase();
  return raw === "on" || raw === "optin" ? raw : "off";
}
