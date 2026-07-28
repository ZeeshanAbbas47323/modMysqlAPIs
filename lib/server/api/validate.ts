import { ApiError } from "./errors";
import { SHEET_WIDTH_IN } from "@/lib/presets";
import type {
  CanvasElement,
  ImageElement,
  Sheet,
  SheetConfig,
  TextElement,
} from "@/lib/types";

// Hand-rolled input validation (no new runtime dependency). Everything here is
// a *gate* on untrusted JSON — it rejects or clamps malformed input before it
// reaches the builder's own modules. It deliberately does no geometry or
// pricing maths of its own: those stay in lib/units.ts, lib/nesting/* and
// lib/presets.ts, which are called unchanged.

// Hard ceilings that keep a hostile payload from exhausting memory. They sit
// far above any realistic build (a 300" sheet holds a few hundred designs).
export const LIMITS = {
  maxSheets: 60,
  maxElementsPerSheet: 2_000,
  maxAssets: 500,
  maxStateBytes: 8 * 1024 * 1024, // 8 MB of JSON state
  maxNameLength: 255,
  maxTextLength: 5_000,
  maxQuantity: 999,
  maxArtifacts: 60,
} as const;

function fail(message: string, details?: unknown): never {
  throw new ApiError("bad_request", message, details);
}

export function asObject(value: unknown, field = "body"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`\`${field}\` must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function asArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) fail(`\`${field}\` must be an array.`);
  return value;
}

/** Finite number within [min, max]. Rejects NaN/Infinity — never silently 0. */
export function num(
  value: unknown,
  field: string,
  min = -1e6,
  max = 1e6
): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) fail(`\`${field}\` must be a finite number.`);
  if (n < min || n > max) {
    fail(`\`${field}\` must be between ${min} and ${max}.`, { received: n });
  }
  return n;
}

export function optNum(
  value: unknown,
  field: string,
  fallback: number,
  min?: number,
  max?: number
): number {
  return value === undefined || value === null
    ? fallback
    : num(value, field, min, max);
}

export function int(value: unknown, field: string, min: number, max: number): number {
  return Math.round(num(value, field, min, max));
}

export function str(value: unknown, field: string, maxLength = 255): string {
  if (typeof value !== "string") fail(`\`${field}\` must be a string.`);
  if (value.length > maxLength) {
    fail(`\`${field}\` must be at most ${maxLength} characters.`);
  }
  return value;
}

export function optStr(
  value: unknown,
  field: string,
  maxLength = 255
): string | undefined {
  return value === undefined || value === null ? undefined : str(value, field, maxLength);
}

export function bool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") fail(`\`${field}\` must be a boolean.`);
  return value;
}

export function oneOf<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
  fallback?: T
): T {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    fail(`\`${field}\` is required.`);
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(`\`${field}\` must be one of: ${allowed.join(", ")}.`, { received: value });
  }
  return value as T;
}

/** Ids we generate (lib/id.ts uid) or accept from the client. */
export function id(value: unknown, field: string): string {
  const s = str(value, field, 64);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) {
    fail(`\`${field}\` must be a URL-safe id (letters, digits, - and _).`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Builder domain objects
// ---------------------------------------------------------------------------

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function color(value: unknown, field: string, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  const s = str(value, field, 9);
  if (!HEX_COLOR.test(s)) fail(`\`${field}\` must be a hex colour like #1a2b3c.`);
  return s;
}

/** The builder's SheetConfig only admits 150 or 300 (lib/types.ts `Dpi`). */
function dpiValue(value: unknown, field: string): SheetConfig["dpi"] {
  if (value === undefined || value === null) return 300;
  const n = num(value, field, 1, 2400);
  if (n !== 150 && n !== 300) fail(`\`${field}\` must be 150 or 300.`, { received: n });
  return n as SheetConfig["dpi"];
}

/**
 * Sheet configuration. Height is accepted as-is here; the store's own
 * `normalizeHeight()` (lib/presets.ts) remains the single authority on which
 * discrete heights are legal and is applied when the state is loaded into the
 * builder. Width is pinned to SHEET_WIDTH_IN exactly as makeSheet() does.
 */
export function sheetConfig(value: unknown, field = "config"): SheetConfig {
  const o = asObject(value, field);
  return {
    widthIn: SHEET_WIDTH_IN,
    heightIn: num(o.heightIn, `${field}.heightIn`, 1, 400),
    dpi: dpiValue(o.dpi, `${field}.dpi`),
    background:
      o.background === null || o.background === undefined
        ? null
        : color(o.background, `${field}.background`, "#ffffff"),
    showBleed: bool(o.showBleed, `${field}.showBleed`, false),
    showSafeZone: bool(o.showSafeZone, `${field}.showSafeZone`, false),
    snapToGrid: bool(o.snapToGrid, `${field}.snapToGrid`, false),
    snapToEdges: bool(o.snapToEdges, `${field}.snapToEdges`, true),
    gridSizeIn: optNum(o.gridSizeIn, `${field}.gridSizeIn`, 0.5, 0.01, 12),
  };
}

function baseElement(o: Record<string, unknown>, field: string) {
  return {
    id: id(o.id, `${field}.id`),
    name: str(o.name ?? "Design", `${field}.name`, LIMITS.maxNameLength),
    x: num(o.x, `${field}.x`, -1e4, 1e4),
    y: num(o.y, `${field}.y`, -1e4, 1e4),
    widthIn: num(o.widthIn, `${field}.widthIn`, 0.01, 400),
    heightIn: num(o.heightIn, `${field}.heightIn`, 0.01, 400),
    rotation: optNum(o.rotation, `${field}.rotation`, 0, -3600, 3600),
    flipX: bool(o.flipX, `${field}.flipX`, false),
    flipY: bool(o.flipY, `${field}.flipY`, false),
    opacity: optNum(o.opacity, `${field}.opacity`, 1, 0, 1),
    locked: bool(o.locked, `${field}.locked`, false),
    visible: bool(o.visible, `${field}.visible`, true),
  };
}

export function canvasElement(value: unknown, field = "element"): CanvasElement {
  const o = asObject(value, field);
  const type = oneOf(o.type, `${field}.type`, ["image", "text"] as const);
  const base = baseElement(o, field);

  if (type === "image") {
    const el: ImageElement = {
      ...base,
      type: "image",
      assetId: id(o.assetId, `${field}.assetId`),
    };
    return el;
  }

  const el: TextElement = {
    ...base,
    type: "text",
    text: str(o.text ?? "", `${field}.text`, LIMITS.maxTextLength),
    fontFamily: str(o.fontFamily ?? "Inter", `${field}.fontFamily`, 120),
    fontSize: optNum(o.fontSize, `${field}.fontSize`, 72, 1, 4000),
    fontWeight: optNum(o.fontWeight, `${field}.fontWeight`, 400, 100, 1000),
    italic: bool(o.italic, `${field}.italic`, false),
    underline: bool(o.underline, `${field}.underline`, false),
    align: oneOf(o.align, `${field}.align`, ["left", "center", "right"] as const, "center"),
    color: color(o.color, `${field}.color`, "#111111"),
    outlineColor: color(o.outlineColor, `${field}.outlineColor`, "#ffffff"),
    outlineWidth: optNum(o.outlineWidth, `${field}.outlineWidth`, 0, 0, 200),
    letterSpacing: optNum(o.letterSpacing, `${field}.letterSpacing`, 0, -200, 200),
    lineHeight: optNum(o.lineHeight, `${field}.lineHeight`, 1.15, 0.1, 10),
    ...(o.quantity !== undefined
      ? { quantity: int(o.quantity, `${field}.quantity`, 1, 500) }
      : {}),
  };
  return el;
}

export function sheet(value: unknown, field = "sheet"): Sheet {
  const o = asObject(value, field);
  const elements = asArray(o.elements ?? [], `${field}.elements`);
  if (elements.length > LIMITS.maxElementsPerSheet) {
    throw new ApiError(
      "payload_too_large",
      `A sheet may hold at most ${LIMITS.maxElementsPerSheet} designs.`
    );
  }
  return {
    id: id(o.id, `${field}.id`),
    name: str(o.name ?? "Sheet 1", `${field}.name`, LIMITS.maxNameLength),
    config: sheetConfig(o.config, `${field}.config`),
    elements: elements.map((e, i) => canvasElement(e, `${field}.elements[${i}]`)),
  };
}

export function sheets(value: unknown, field = "sheets"): Sheet[] {
  const arr = asArray(value, field);
  if (arr.length === 0) fail(`\`${field}\` must contain at least one sheet.`);
  if (arr.length > LIMITS.maxSheets) {
    throw new ApiError(
      "payload_too_large",
      `A session may hold at most ${LIMITS.maxSheets} sheets.`
    );
  }
  const parsed = arr.map((s, i) => sheet(s, `${field}[${i}]`));
  const seen = new Set<string>();
  for (const s of parsed) {
    if (seen.has(s.id)) fail(`Duplicate sheet id "${s.id}".`);
    seen.add(s.id);
  }
  return parsed;
}

/**
 * Server-side asset record. Unlike the builder's LibraryAsset this carries no
 * `src` data URL — the bytes live in S3 and are resolved to a presigned URL on
 * read. Keeping base64 out of the DB is what makes state storage viable.
 */
export interface SessionAsset {
  id: string;
  name: string;
  s3Key: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  sizeBytes: number;
  createdAt: number;
  dpi?: number;
  bgRemoved?: boolean;
  upscaled?: boolean;
  cropped?: boolean;
  textRemoved?: boolean;
}

export function sessionAsset(value: unknown, field = "asset"): SessionAsset {
  const o = asObject(value, field);
  return {
    id: id(o.id, `${field}.id`),
    name: str(o.name ?? "Image", `${field}.name`, LIMITS.maxNameLength),
    s3Key: str(o.s3Key, `${field}.s3Key`, 500),
    mimeType: str(o.mimeType ?? "image/png", `${field}.mimeType`, 100),
    naturalWidth: int(o.naturalWidth ?? 0, `${field}.naturalWidth`, 0, 200_000),
    naturalHeight: int(o.naturalHeight ?? 0, `${field}.naturalHeight`, 0, 200_000),
    sizeBytes: int(o.sizeBytes ?? 0, `${field}.sizeBytes`, 0, 5e9),
    createdAt: optNum(o.createdAt, `${field}.createdAt`, Date.now(), 0, 1e15),
    ...(o.dpi != null ? { dpi: int(o.dpi, `${field}.dpi`, 1, 20_000) } : {}),
    bgRemoved: bool(o.bgRemoved, `${field}.bgRemoved`, false),
    upscaled: bool(o.upscaled, `${field}.upscaled`, false),
    cropped: bool(o.cropped, `${field}.cropped`, false),
    textRemoved: bool(o.textRemoved, `${field}.textRemoved`, false),
  };
}

export function sessionAssets(value: unknown, field = "assets"): SessionAsset[] {
  const arr = asArray(value ?? [], field);
  if (arr.length > LIMITS.maxAssets) {
    throw new ApiError(
      "payload_too_large",
      `A session may hold at most ${LIMITS.maxAssets} assets.`
    );
  }
  return arr.map((a, i) => sessionAsset(a, `${field}[${i}]`));
}

/** Parse a JSON request body, rejecting oversized or malformed payloads. */
export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > LIMITS.maxStateBytes) {
    throw new ApiError(
      "payload_too_large",
      `Request body exceeds ${Math.round(LIMITS.maxStateBytes / 1024 / 1024)} MB.`
    );
  }
  const text = await req.text();
  if (text.length > LIMITS.maxStateBytes) {
    throw new ApiError(
      "payload_too_large",
      `Request body exceeds ${Math.round(LIMITS.maxStateBytes / 1024 / 1024)} MB.`
    );
  }
  if (!text.trim()) return {};
  try {
    return asObject(JSON.parse(text));
  } catch {
    throw new ApiError("bad_request", "Request body must be valid JSON.");
  }
}
